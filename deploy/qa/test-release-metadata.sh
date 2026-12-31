#!/usr/bin/env bash
# Tests the installed driver's eligibility functions without touching host state.
set -euo pipefail
source "$(dirname "$0")/../deploy-web.sh"

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
# Exercise the real monotonic clock and timeout executable before the
# eligibility fixtures replace them with deterministic synthetic readings.
(
    init_release_budget
    phase_deadline=$(($(release_clock_seconds) + 5))
    status=0
    run_budgeted bash -c 'exec sleep 10' > "$scratch/slow-stdout" 2> "$scratch/slow-stderr" || status=$?
    [[ $status == 124 ]]
    grep -Fq 'preparation time budget exhausted while running bash' "$scratch/slow-stderr"
    [[ $(release_clock_seconds) -le $((phase_deadline + 2)) ]]
)
printf 'PASS real_blocking_command_timeout\n'
(
    init_release_budget
    phase_deadline=$(($(release_clock_seconds) + 6))
    status=0
    run_budgeted bash -c 'trap "" TERM; exec sleep 10' > "$scratch/kill-stdout" 2> "$scratch/kill-stderr" || status=$?
    [[ $status == 137 ]]
    grep -Fq 'preparation time budget exhausted while running bash' "$scratch/kill-stderr"
    [[ $(release_clock_seconds) -le $((phase_deadline + 2)) ]]
)
printf 'PASS real_kill_after_grace\n'
# A flock on an inherited descriptor must remain held by the driver even
# after the bounded child has exited; otherwise concurrent rollouts could run.
(
    init_release_budget
    lock="$scratch/inherited-lock"
    exec 9>"$lock"
    run_budgeted flock -w 1 9
    if flock -n "$lock" true; then
        echo 'Bounded flock did not retain the deployment lock.' >&2
        exit 1
    fi
    exec 9>&-
    flock -n "$lock" true
)
printf 'PASS inherited_lock_remains_held\n'

release_clock_seconds() {
    printf '%s\n' "$fixture_seconds"
}

repo=getwinharris/agency
run_id=710
attempt=2
sha=1111111111111111111111111111111111111111

jq -n --arg repo "$repo" --arg sha "$sha" '{
    id:710,path:".github/workflows/web.yml",name:"Public web",event:"push",
    head_branch:"main",head_sha:$sha,head_repository:{full_name:$repo},
    run_attempt:2,status:"in_progress",conclusion:null
}' > "$scratch/run"
jq -n --arg sha "$sha" '{jobs: ["app / app","core / core","web"] | to_entries | map({
    id:(100 + .key),name:.value,run_id:710,run_attempt:2,head_sha:$sha,
    status:"completed",conclusion:"success"
})}' > "$scratch/jobs"

fixture() {
    dir="$scratch/$1"
    mkdir "$dir"
    cp "$scratch/run" "$dir/run"
    cp "$scratch/jobs" "$dir/jobs"
    echo 0 > "$dir/reads"
    : > "$dir/sleeps"
    fixture_seconds=0
    init_release_budget
}

# gh runs inside a command substitution. Keep counters in the fixture so each
# invocation can return a different snapshot, just like independent API reads.
gh() {
    local count response
    count=$(<"$dir/reads")
    case "$*" in
        "api -H Cache-Control: no-cache repos/$repo/actions/runs/$run_id")
            count=$((count + 1))
            echo "$count" > "$dir/reads"
            response=run ;;
        "api -H Cache-Control: no-cache --paginate repos/$repo/actions/runs/$run_id/jobs?filter=all&per_page=100")
            response=jobs ;;
        *) echo 'Unexpected GitHub API request' >&2; return 1 ;;
    esac
    if [[ -e "$dir/$response-$count" ]]; then
        response="$response-$count"
    fi
    cat "$dir/$response"
}

# The eligibility fixtures supply synthetic API responses and advance the
# clock instead of sleeping. The two preceding tests use the actual timeout
# executable against deliberately slow local children.
timeout() {
    [[ "$1" == --kill-after=2s && "$2" =~ ^[1-9][0-9]*s$ ]] || return 1
    shift 2
    "$@"
}

sleep() {
    [[ $1 == 15 ]] || return 1
    echo "$1" >> "$dir/sleeps"
    fixture_seconds=$((fixture_seconds + $1))
}

expect() {
    local expected=$1 reads=$2 reason=$3 actual=denied
    if verify_build > "$dir/stdout" 2> "$dir/stderr"; then actual=verified; fi
    if [[ $actual != "$expected" || $(<"$dir/reads") != "$reads" ||
        $(wc -l < "$dir/sleeps") -ne $((reads - 1)) ]] ||
        { [[ -n $reason ]] && ! grep -Fq -- "$reason" "$dir/stderr"; }; then
        cat "$dir/stderr" >&2
        echo "Unexpected result in ${dir##*/}: $actual, $(<"$dir/reads") reads." >&2
        return 1
    fi
    if [[ $expected == verified && $reads -gt 1 ]]; then
        grep -Fq "verified on metadata read $reads/5" "$dir/stderr"
    fi
    printf 'PASS %s (%d reads)\n' "${dir##*/}" "$reads"
}

fixture ready
expect verified 1 ''

fixture previously_completed
jq '.status="completed"|.conclusion="success"' "$scratch/run" > "$dir/run"
expect verified 1 ''

fixture stale_run_then_ready
jq '.status="queued"' "$scratch/run" > "$dir/run-1"
expect verified 2 'workflow has not started'

fixture stale_attempt_then_ready
jq '.run_attempt=1|.status="completed"|.conclusion="failure"' "$scratch/run" > "$dir/run-1"
expect verified 2 'requested run attempt not visible'

fixture required_job_missing_then_in_progress_then_ready
jq '.jobs |= map(select(.name!="web"))' "$scratch/jobs" > "$dir/jobs-1"
jq '(.jobs[]|select(.name=="web")) |= (.status="in_progress"|.conclusion=null)' "$scratch/jobs" > "$dir/jobs-2"
expect verified 3 'required job success not visible: web'

fixture failed_job_recovery_inherits_success
jq '(.jobs[]|select(.name!="web")|.run_attempt)=1 |
    .jobs += [(.jobs[-1] | .id=80 | .run_attempt=1 | .conclusion="failure")]' "$scratch/jobs" > "$dir/jobs"
expect verified 1 ''

fixture prior_failure_is_never_authorized_until_replacement_visible
jq '(.jobs[]|select(.name=="web")) |= (.run_attempt=1|.conclusion="failure")' "$scratch/jobs" > "$dir/jobs-1"
expect verified 2 'required job success not visible: web'

fixture prior_failure_without_replacement_expires
jq '(.jobs[]|select(.name=="web")) |= (.run_attempt=1|.conclusion="failure")' "$scratch/jobs" > "$dir/jobs"
expect denied 5 'required job success not visible: web'

fixture latest_attempt_failure_outranks_older_success
jq '.jobs[-1].conclusion="timed_out" |
    .jobs += [(.jobs[-1] | .id=999 | .run_attempt=1 | .conclusion="success")]' "$scratch/jobs" > "$dir/jobs"
expect denied 1 'unsuccessful required jobs: web'

fixture latest_failed_job_wins_across_pages
jq -c '.' "$scratch/jobs" > "$dir/jobs"
jq -c '{jobs:[(.jobs[-1] | .id+=1 | .conclusion="failure")]}' "$scratch/jobs" >> "$dir/jobs"
expect denied 1 'unsuccessful required jobs: web'

fixture pending_then_failure
jq '(.jobs[0]) |= (.status="queued"|.conclusion=null)' "$scratch/jobs" > "$dir/jobs-1"
jq '.jobs[0].conclusion="cancelled"' "$scratch/jobs" > "$dir/jobs"
expect denied 2 'unsuccessful required jobs: app / app'

fixture permanently_incomplete
jq '.jobs=[]' "$scratch/jobs" > "$dir/jobs"
expect denied 5 'metadata read 5/5: pending'

fixture terminal_workflow
jq '.status="completed"|.conclusion="failure"' "$scratch/run" > "$dir/run"
expect denied 1 'unsuccessful workflow'

for change in '.id=711' '.head_sha="wrong"' '.head_repository.full_name="other/agency"' \
    '.event="pull_request"' '.head_branch="other"' '.path=".github/workflows/other.yml"' '.name="other"'; do
    fixture "wrong_run_identity_$(printf '%s' "$change" | cut -d= -f1)"
    jq "$change" "$scratch/run" > "$dir/run"
    expect denied 1 'workflow identity mismatch'
done

fixture newer_run_attempt
jq '.run_attempt=3' "$scratch/run" > "$dir/run"
expect denied 1 'superseded run attempt'

fixture distant_future_request
attempt=4
expect denied 1 'requested run attempt too far ahead'
attempt=2

fixture newer_job_attempt
jq '.jobs[1].run_attempt=3' "$scratch/jobs" > "$dir/jobs"
expect denied 1 'superseded job attempt'

fixture wrong_job_identity
jq '.jobs[2].head_sha="wrong"' "$scratch/jobs" > "$dir/jobs"
expect denied 1 'job identity mismatch'

fixture read_error
rm -- "$dir/run"
expect denied 1 'Cannot read or parse GitHub release metadata'

fixture invalid_jobs
echo 'not JSON' > "$dir/jobs"
expect denied 1 'Cannot read or parse GitHub release metadata'

# A prior slow lock/download/pull has left only 20 seconds of preparation
# time. One 15-second pending wait fits, but the second must not consume
# the activation/rollback reserve.
fixture metadata_stops_at_preparation_deadline
phase_deadline=20
jq '.jobs=[]' "$scratch/jobs" > "$dir/jobs"
if verify_build > "$dir/stdout" 2> "$dir/stderr"; then
    echo 'Unexpected acceptance after preparation deadline.' >&2
    exit 1
fi
[[ $(<"$dir/reads") == 2 && $(wc -l < "$dir/sleeps") == 1 ]] ||
    { echo 'Metadata retry consumed the reserved deployment time.' >&2; exit 1; }
grep -Fq 'preparation time budget' "$dir/stderr"
printf 'PASS metadata_stops_at_preparation_deadline\n'

# The first eligibility gate consumes a full four waits after the simulated
# lock. A slow image preparation leaves insufficient time for another wait:
# the second gate must not reset the shared clock or activate.
fixture shared_clock_across_two_verification_gates
fixture_seconds=120
for n in 1 2 3 4; do
    jq '.jobs=[]' "$scratch/jobs" > "$dir/jobs-$n"
done
expect verified 5 'required job success not visible'
fixture_seconds=$((fixture_seconds + 45))
echo 0 > "$dir/reads"
: > "$dir/sleeps"
if verify_build > "$dir/stdout" 2> "$dir/stderr"; then
    echo 'Second metadata gate reset the preparation clock.' >&2
    exit 1
fi
[[ $(<"$dir/reads") == 1 && ! -s "$dir/sleeps" ]]
grep -Fq 'preparation time budget' "$dir/stderr"
fixture_seconds=$preparation_deadline
if begin_activation 2> "$dir/activation-stderr"; then
    echo 'Activation started after preparation time was exhausted.' >&2
    exit 1
fi
[[ $phase_name == preparation ]]
printf 'PASS shared_clock_across_two_verification_gates\n'

# If health checks consume the activation budget, recovery can still start
# immediately with its own absolute deadline. It cannot restart the 10-minute
# systemd clock, and exhausted recovery leaves the pending receipt intact.
fixture phase_reserve
fixture_seconds=$((preparation_deadline - 3))
begin_activation
[[ $phase_name == activation && $phase_deadline == 410 ]]
fixture_seconds=$activation_deadline
if run_budgeted true 2> "$dir/phase-stderr"; then
    echo 'Activation continued into the rollback reserve.' >&2
    exit 1
fi
set_release_phase rollback
[[ $phase_deadline == 560 && $((phase_deadline - fixture_seconds)) == 150 ]]
run_budgeted true
fixture_seconds=$rollback_deadline
if run_budgeted true 2> "$dir/phase-stderr"; then
    echo 'Rollback exceeded its own deadline.' >&2
    exit 1
fi
printf 'PASS phase_reserve\n'
