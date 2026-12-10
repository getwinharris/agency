"""Supervise disposable Windows reporting fixtures with the existing preview job launcher."""

import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "core/src/preview"))
from client import windows_start

JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1
JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000


class JobAccounting(ctypes.Structure):
    _fields_ = [
        ("total_user_time", ctypes.c_longlong),
        ("total_kernel_time", ctypes.c_longlong),
        ("period_user_time", ctypes.c_longlong),
        ("period_kernel_time", ctypes.c_longlong),
        ("page_faults", wintypes.DWORD),
        ("total_processes", wintypes.DWORD),
        ("active_processes", wintypes.DWORD),
        ("terminated_processes", wintypes.DWORD),
    ]


class BasicJobLimits(ctypes.Structure):
    _fields_ = [
        ("process_user_time", ctypes.c_longlong),
        ("job_user_time", ctypes.c_longlong),
        ("flags", wintypes.DWORD),
        ("min_working_set", ctypes.c_size_t),
        ("max_working_set", ctypes.c_size_t),
        ("active_process_limit", wintypes.DWORD),
        ("affinity", ctypes.c_size_t),
        ("priority_class", wintypes.DWORD),
        ("scheduling_class", wintypes.DWORD),
    ]


class ExtendedJobLimits(ctypes.Structure):
    _fields_ = [
        ("basic", BasicJobLimits),
        ("io_counters", ctypes.c_ulonglong * 6),
        ("process_memory_limit", ctypes.c_size_t),
        ("job_memory_limit", ctypes.c_size_t),
        ("peak_process_memory", ctypes.c_size_t),
        ("peak_job_memory", ctypes.c_size_t),
    ]


def terminate_and_drain(kernel, process, job):
    deadline = time.monotonic() + 8
    if not kernel.TerminateJobObject(job, 1):
        raise ctypes.WinError(ctypes.get_last_error())
    process.wait(timeout=max(0, deadline - time.monotonic()))
    # The launcher handle is still held by Popen even after wait().
    process._handle.Close()
    info = JobAccounting()
    while True:
        if not kernel.QueryInformationJobObject(
            job, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, ctypes.byref(info), ctypes.sizeof(info), None,
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        if info.active_processes == 0:
            return
        if time.monotonic() >= deadline:
            raise TimeoutError("Windows report QA fixture job still has active processes")
        time.sleep(0.05)


def supervise(command):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel.QueryInformationJobObject.argtypes = (
        wintypes.HANDLE, wintypes.INT, wintypes.LPVOID, wintypes.DWORD, wintypes.LPDWORD,
    )
    kernel.SetInformationJobObject.argtypes = (wintypes.HANDLE, wintypes.INT, wintypes.LPVOID, wintypes.DWORD)
    finished = threading.Event()

    def wait_for_owner():
        # The control pipe belongs only to the supervisor. EOF also handles
        # an abrupt exit by the Node QA driver.
        try:
            os.read(sys.stdin.fileno(), 1)
        finally:
            finished.set()

    process, job = windows_start(command, stdin=subprocess.DEVNULL)
    try:
        # Fixture jobs must also stop if the supervisor dies or cannot drain.
        limits = ExtendedJobLimits()
        limits.basic.flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not kernel.SetInformationJobObject(
            job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ctypes.byref(limits), ctypes.sizeof(limits),
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        threading.Thread(target=wait_for_owner, daemon=True).start()
        while not finished.wait(0.05):
            exit_code = process.poll()
            if exit_code is not None:
                raise RuntimeError(f"Windows report QA fixture launcher exited early ({exit_code})")
    finally:
        try:
            terminate_and_drain(kernel, process, job)
        finally:
            kernel.CloseHandle(job)


if __name__ == "__main__":
    supervise(sys.argv[1:])
