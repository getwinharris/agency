const rail = document.querySelector("[data-client-rail]");

if (rail) {
  const viewport = rail.querySelector("[data-client-viewport]");
  const logos = viewport.querySelector(".client-logos");
  const controls = rail.querySelector("[data-client-controls]");
  const motion = controls.querySelector("[data-client-motion]");
  const hint = rail.querySelector("[data-client-hint]");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const speed = 42;
  const holdDelay = 500;

  let duplicate;
  let period = 0;
  let offset = 0;
  let velocity = 0;
  let time = 0;
  let frame = 0;
  let visible = false;
  let paused = false;
  let hover = false;
  let touchId = null;
  let manualTimer = 0;
  let hintTimer = 0;
  let hoveredLogo;

  function schedule() {
    if (frame || !period || !visible || document.hidden) return;
    time = 0;
    frame = requestAnimationFrame(tick);
  }

  function tick(now) {
    frame = 0;
    if (!period || !visible || document.hidden) {
      velocity = 0;
      return;
    }
    const seconds = time ? Math.min((now - time) / 1000, .05) : 0;
    time = now;
    const native = touchId !== null || manualTimer || viewport.contains(document.activeElement);
    const target = paused || hover || native ? 0 : speed;
    velocity = native ? 0 : velocity + (target - velocity) * (1 - Math.exp(-seconds / .105));

    if (Math.abs(viewport.scrollLeft - offset) > 1 || velocity < .5) offset = viewport.scrollLeft;
    if (velocity >= .5) {
      offset = (offset + velocity * seconds) % period;
      viewport.scrollLeft = offset;
    }
    if (target || velocity >= .5) frame = requestAnimationFrame(tick);
  }

  function measure() {
    const overflowing = logos.offsetWidth > viewport.clientWidth;
    const shouldLoop = overflowing && !reduced.matches;
    controls.hidden = !overflowing;
    motion.hidden = !shouldLoop;
    if (shouldLoop && !duplicate) {
      duplicate = logos.cloneNode(true);
      duplicate.setAttribute("aria-hidden", "true");
      duplicate.removeAttribute("aria-label");
      for (const link of duplicate.querySelectorAll("a")) link.tabIndex = -1;
      logos.after(duplicate);
    } else if (!shouldLoop && duplicate) {
      if (period) viewport.scrollLeft %= period;
      duplicate.remove();
      duplicate = undefined;
    }
    viewport.toggleAttribute("data-loop", shouldLoop);
    period = duplicate ? duplicate.offsetLeft - logos.offsetLeft : 0;
    schedule();
  }

  function restForManualScroll() {
    window.clearTimeout(manualTimer);
    manualTimer = window.setTimeout(() => {
      manualTimer = 0;
      schedule();
    }, 1000);
    velocity = 0;
  }

  function browse(direction) {
    restForManualScroll();
    const distance = Math.round(viewport.clientWidth * .68);
    if (period && direction < 0 && viewport.scrollLeft < distance) {
      viewport.scrollLeft += period;
    } else if (period && direction > 0 && viewport.scrollLeft >= period) {
      viewport.scrollLeft -= period;
    }
    viewport.scrollBy({ left: direction * distance, behavior: reduced.matches ? "instant" : "smooth" });
  }

  function clearHint() {
    window.clearTimeout(hintTimer);
    hoveredLogo = undefined;
    hint.hidden = true;
  }

  function updateHint(event) {
    const logo = event.target.closest(".client-logo");
    if (!logo) {
      clearHint();
      return;
    }
    hint.style.setProperty("--hint-x", `${event.clientX + 14}px`);
    hint.style.setProperty("--hint-y", `${event.clientY + 16}px`);
    if (logo === hoveredLogo) return;
    clearHint();
    hoveredLogo = logo;
    hintTimer = window.setTimeout(() => { hint.hidden = false; }, holdDelay);
  }

  viewport.addEventListener("pointerenter", (event) => {
    if (event.pointerType !== "mouse") return;
    hover = true;
    updateHint(event);
    schedule();
  });
  viewport.addEventListener("pointermove", (event) => {
    if (event.pointerType === "mouse") updateHint(event);
  });
  viewport.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "mouse") return;
    hover = false;
    clearHint();
    schedule();
  });
  viewport.addEventListener("pointerdown", (event) => {
    clearHint();
    if (event.pointerType === "mouse") return;
    touchId = event.pointerId;
    restForManualScroll();
  });
  function releaseTouch(event) {
    if (event.pointerId !== touchId) return;
    touchId = null;
    restForManualScroll();
  }
  window.addEventListener("pointerup", releaseTouch);
  window.addEventListener("pointercancel", releaseTouch);
  viewport.addEventListener("wheel", restForManualScroll, { passive: true });
  viewport.addEventListener("focusin", schedule);
  viewport.addEventListener("focusout", schedule);
  window.addEventListener("scroll", clearHint, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearHint();
    schedule();
  });
  motion.addEventListener("click", () => {
    paused = !paused;
    motion.textContent = paused ? "Play" : "Pause";
    motion.setAttribute("aria-label", paused ? "Play client logo motion" : "Pause client logo motion");
    schedule();
  });
  controls.querySelector("[data-client-previous]").addEventListener("click", () => browse(-1));
  controls.querySelector("[data-client-next]").addEventListener("click", () => browse(1));
  reduced.addEventListener("change", measure);

  const resize = new ResizeObserver(measure);
  resize.observe(viewport);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    schedule();
  }).observe(viewport);

  rail.setAttribute("data-enhanced", "");
  measure();
}
