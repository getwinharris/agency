#!/usr/bin/env bash
# Share the release clock across lock acquisition, both metadata gates,
# image preparation, activation and recovery. The service wrapper stays at
# 10 minutes. These absolute limits leave 150 seconds for rollback even if
# activation uses its entire allocation, plus 40 seconds of outer margin.
release_clock_seconds() {
    local uptime rest
    read -r uptime rest < /proc/uptime || return 1
    if [[ ! $uptime =~ ^[0-9]+[.][0-9]+$ ]]; then
        echo 'Cannot read the monotonic release clock.' >&2
        return 1
    fi
    printf '%s\n' "${uptime%%.*}"
}

init_release_budget() {
    local started
    started=$(release_clock_seconds) || return 1
    preparation_deadline=$((started + 240))
    activation_deadline=$((started + 410))
    rollback_deadline=$((started + 560))
    set_release_phase preparation
}

set_release_phase() {
    phase_name=$1
    case "$phase_name" in
        preparation) phase_deadline=$preparation_deadline ;;
        activation) phase_deadline=$activation_deadline ;;
        rollback) phase_deadline=$rollback_deadline ;;
        *) return 2 ;;
    esac
}

require_budget() {
    local work_seconds=${1:-1} now
    now=$(release_clock_seconds) || return 1
    # Account for the termination grace before the absolute phase deadline.
    if ((phase_deadline - now < work_seconds + 2)); then
        printf 'Agency web %s time budget exhausted.\n' "$phase_name" >&2
        return 124
    fi
}

run_budgeted() {
    local now remaining status=0
    now=$(release_clock_seconds) || return 1
    remaining=$((phase_deadline - now - 2))
    if ((remaining < 1)); then
        printf 'Agency web %s time budget exhausted.\n' "$phase_name" >&2
        return 124
    fi
    timeout --kill-after=2s "${remaining}s" "$@" || status=$?
    if ((status == 124 || status == 137)); then
        printf 'Agency web %s time budget exhausted while running %s.\n' "$phase_name" "${1##*/}" >&2
    fi
    return "$status"
}

budgeted_sleep() {
    require_budget "$1" && run_budgeted sleep "$1"
}

begin_activation() {
    require_budget && set_release_phase activation
}

# Read-only release eligibility, shared with the checkout regression harness.
build_metadata_state() {
    local run state jobs
    run=$(run_budgeted gh api -H 'Cache-Control: no-cache' "repos/$repo/actions/runs/$run_id") || return 1
    state=$(run_budgeted jq -er --arg repo "$repo" --arg run "$run_id" --arg sha "$sha" --argjson attempt "$attempt" '
        if (.id | tostring) != $run or .path != ".github/workflows/web.yml" or .name != "Public web"
            or .event != "push" or .head_branch != "main" or .head_sha != $sha
            or .head_repository.full_name != $repo then "refused: workflow identity mismatch"
        elif (.run_attempt | type) != "number" or .run_attempt < 1 or .run_attempt != (.run_attempt | floor)
            then "refused: invalid run attempt"
        elif .run_attempt > $attempt then "refused: superseded run attempt"
        elif .run_attempt == ($attempt - 1) then "pending: requested run attempt not visible"
        elif .run_attempt < $attempt then "refused: requested run attempt too far ahead"
        elif .status == "completed" then
            if .conclusion == "success" then "eligible" else "refused: unsuccessful workflow" end
        elif .conclusion != null then "refused: inconsistent workflow status"
        elif .status == "in_progress" then "eligible"
        elif (.status as $s | ["queued","requested","pending","waiting"] | index($s)) != null
            then "pending: workflow has not started"
        else "refused: unknown workflow status" end
    ' <<< "$run") || return 1
    if [[ $state != eligible ]]; then
        printf '%s\n' "$state"
        return
    fi

    # Failed-job reruns can inherit upstream successes. Select the latest record
    # for each required name across pages, including failures and pending jobs.
    jobs=$(run_budgeted gh api -H 'Cache-Control: no-cache' --paginate "repos/$repo/actions/runs/$run_id/jobs?filter=all&per_page=100") || return 1
    run_budgeted jq -ers --arg run "$run_id" --arg sha "$sha" --argjson attempt "$attempt" '
        if length == 0 or any(.[]; (.jobs | type) != "array") then error("invalid jobs response") else
        ["app / app","core / core","web"] as $required |
        [.[].jobs[]] as $all |
        [$all[] | select(.name as $name | $required | index($name))] as $jobs |
        if any($all[]; (.run_id | tostring) != $run or .head_sha != $sha)
            then "refused: job identity mismatch"
        elif any($all[]; (.run_attempt | type) != "number" or .run_attempt < 1
            or .run_attempt != (.run_attempt | floor)) then "refused: invalid job attempt"
        elif any($all[]; .run_attempt > $attempt) then "refused: superseded job attempt"
        elif any($jobs[]; (.id | type) != "number" or .id < 1 or .id != (.id | floor))
            then "refused: invalid required job ID"
        else
            ($jobs | group_by(.name) | map(max_by([.run_attempt, .id]))) as $latest |
            [$latest[] | select(.run_attempt == $attempt and .status == "completed" and .conclusion != "success") | .name] as $failed |
            if ($failed | length) > 0 then "refused: unsuccessful required jobs: " + ($failed | join(", "))
            elif any($latest[]; .status != "completed" and
                (.conclusion != null or (.status as $s | ["queued","requested","pending","waiting","in_progress"] | index($s)) == null))
                then "refused: unknown required job status"
            else ($required - [$latest[] | select(.status == "completed" and .conclusion == "success") | .name]) as $missing |
                if ($missing | length) == 0 then "verified"
                else "pending: required job success not visible: " + ($missing | join(", ")) end
            end
        end end
    ' <<< "$jobs"
}

verify_build() {
    local state read_number
    for read_number in 1 2 3 4 5; do
        if ! state=$(build_metadata_state); then
            echo 'Cannot read or parse GitHub release metadata.' >&2
            return 1
        fi
        if [[ $state == verified ]]; then
            if (( read_number > 1 )); then
                printf 'Public web run %s/%s verified on metadata read %s/5.\n' "$run_id" "$attempt" "$read_number" >&2
            fi
            return 0
        fi
        printf 'Public web run %s/%s metadata read %s/5: %s.\n' "$run_id" "$attempt" "$read_number" "$state" >&2
        [[ $state == pending:* && $read_number -lt 5 ]] || return 1
        budgeted_sleep 15 || return 1
    done
}

# The real SSH entrypoint executes this file. Sourcing it loads only the
# read-only verification functions, without opening the host config or lock.
if [[ ${BASH_SOURCE[0]} != "$0" ]]; then
    return 0
fi

set -euo pipefail
umask 077
init_release_budget

repo=getwinharris/agency
state_dir=/var/lib/bapx-agency-web-deploy
state_file="$state_dir/last-good.json"
failed_file="$state_dir/failed-run"
pending_file="$state_dir/pending.json"
service=agency-web
image_pattern='^ghcr\.io/getwinharris/agency-web@sha256:[a-f0-9]{64}$'
image_id_pattern='^sha256:[a-f0-9]{64}$'
sha_pattern='^[a-f0-9]{40}$'
hash_pattern='^[a-f0-9]{64}$'

if [[ $# -ne 3 || ! $1 =~ $sha_pattern || ! $2 =~ ^[1-9][0-9]*$ || ! $3 =~ ^[1-9][0-9]*$ ]]; then
    echo 'Usage: deploy-web SHA RUN_ID ATTEMPT' >&2
    exit 2
fi
sha=$1
run_id=$2
attempt=$3

# The installation directory and configuration are owned by root.
source /etc/bapx-agency/web-deploy.conf
if [[ ! ${project_name:-} =~ ^[a-z0-9][a-z0-9_-]*$ || ${project_dir:-} != /* ]]; then
    echo 'Set the existing Compose project name and absolute directory in web-deploy.conf.' >&2
    exit 1
fi
compose_file="$project_dir/docker-compose.yml"
override_file="$project_dir/agency-web.compose.yml"

exec 9>/run/lock/bapx-www-deploy.lock
if ! run_budgeted flock -w 120 9; then
    echo 'Agency web deployment lock is busy. Rerun the deploy job.' >&2
    exit 1
fi

compose_with() {
    local image=$1 config=$2
    shift 2
    BAPX_WEB_IMAGE=$image run_budgeted docker compose --project-name "$project_name" \
        --project-directory "$project_dir" -f "$compose_file" -f "$config" "$@"
}

compose() {
    local image=$1
    shift
    compose_with "$image" "$override_file" "$@"
}

main_sha() {
    local head
    head=$(run_budgeted gh api "repos/$repo/git/ref/heads/main" --jq .object.sha) || return 1
    [[ $head =~ $sha_pattern ]] || return 1
    printf '%s\n' "$head"
}

is_ancestor() {
    [[ $1 == "$2" ]] && return 0
    run_budgeted gh api "repos/$repo/compare/$1...$2" \
        --jq '.merge_base_commit.sha' | run_budgeted grep -Fxq -- "$1"
}

file_hash() {
    local hash
    hash=$(run_budgeted sha256sum -- "$1") || return 1
    printf '%s\n' "${hash%% *}"
}

snapshot_path() {
    printf '%s/compose-%s.yml\n' "$state_dir" "$1"
}

save_snapshot() {
    local source=$1 hash=$2 snapshot
    snapshot=$(snapshot_path "$hash")
    if [[ -e $snapshot ]]; then
        [[ $(file_hash "$snapshot") == "$hash" ]]
        return
    fi
    run_budgeted install -m 0600 -- "$source" "$stage/snapshot.yml" || return 1
    run_budgeted mv -f -- "$stage/snapshot.yml" "$snapshot"
}

install_override() {
    local source=$1 temporary
    if [[ -z $source ]]; then
        run_budgeted rm -f -- "$override_file"
        return
    fi
    temporary=$(run_budgeted mktemp "$project_dir/.agency-web.compose.XXXXXX") || return 1
    if run_budgeted install -m 0644 -- "$source" "$temporary" && run_budgeted mv -f -- "$temporary" "$override_file"; then
        return 0
    fi
    run_budgeted rm -f -- "$temporary"
    return 1
}

health_matches() {
    run_budgeted jq -e --arg revision "$1" \
        '.ready == true and .service == "bapx-web" and (if $revision == "" then .revision == null else .revision == $revision end)' >/dev/null
}

image_health_revision() {
    local config revision
    config=$(run_budgeted docker image inspect --format '{{json .Config.Env}}' "$1") || return 1
    revision=$(run_budgeted jq -er '[.[]? | select(startswith("BAPX_WEB_REVISION=")) |
        ltrimstr("BAPX_WEB_REVISION=")][0] // ""' <<< "$config") || return 1
    [[ -z $revision || $revision =~ $sha_pattern ]] || return 1
    printf '%s\n' "$revision"
}

check_container() {
    local image=$1 revision=$2 container image_id ip
    container=$(compose "$image" ps -q "$service") || return 1
    [[ -n $container ]] || return 1
    image_id=$(run_budgeted docker image inspect --format '{{.Id}}' "$image") || return 1
    [[ $(run_budgeted docker inspect --format '{{.Image}}' "$container") == "$image_id" ]] || return 1
    ip=$(run_budgeted docker inspect --format '{{(index .NetworkSettings.Networks "'"$project_name"'_default").IPAddress}}' "$container") || return 1
    [[ -n $ip ]] || return 1
    run_budgeted curl --noproxy '*' --fail --silent --show-error --max-time 4 -H 'Host: localhost' "http://$ip:8080/healthz" |
        health_matches "$revision"
}

wait_for() {
    local limit=$1 attempt
    shift
    for ((attempt = 1; attempt <= limit; attempt++)); do
        if "$@"; then
            return 0
        fi
        budgeted_sleep 2 || return 1
    done
    return 1
}

check_public() {
    local revision=$1 host path marker page status
    while read -r host path marker; do
        page=$(run_budgeted curl --noproxy '*' --resolve "$host:443:127.0.0.1" \
            --fail --silent --show-error --max-time 8 "https://$host$path") || return 1
        if [[ ${page,,} != *"${marker,,}"* ]]; then
            printf 'Expected page marker is missing at https://%s%s.\n' "$host" "$path" >&2
            return 1
        fi
        if ! run_budgeted curl --noproxy '*' --resolve "$host:443:127.0.0.1" \
            --fail --silent --show-error --max-time 8 "https://$host/healthz" | health_matches "$revision"; then
            printf 'Unexpected web health or revision at https://%s/healthz.\n' "$host" >&2
            return 1
        fi
    done <<'ROUTES'
bapx.in / <h1 id="headline">
www.bapx.in / <h1 id="headline">
docs.bapx.in / bapX Agents documentation
mediahub.bapx.in /clients/nebo-lifestyle-clinic/ Nebo Lifestyle Clinic
admin.bapx.in / <h1 id="login-title">Sign in</h1>
ROUTES
    status=$(run_budgeted curl --noproxy '*' --resolve 'admin.bapx.in:443:127.0.0.1' \
        --silent --show-error --max-time 8 --output /dev/null --write-out '%{http_code}' \
        https://admin.bapx.in/api/admin/session) || return 1
    if [[ $status != 401 ]]; then
        printf 'Admin session check returned HTTP %s instead of 401.\n' "$status" >&2
        return 1
    fi
}

check_app() {
    local revision=$1 host=app.bapx.in redirect
    redirect=$(run_budgeted curl --noproxy '*' --resolve "$host:443:127.0.0.1" \
        --fail --silent --show-error --max-time 4 --output /dev/null \
        --write-out '%{http_code} %{redirect_url}' "https://$host/") || return 1
    if [[ $redirect != '307 https://bapx.in/account/' ]]; then
        printf 'Unexpected App account redirect at https://%s/.\n' "$host" >&2
        return 1
    fi
    run_budgeted curl --noproxy '*' --resolve "$host:443:127.0.0.1" \
        --fail --silent --show-error --max-time 4 "https://$host/healthz" |
        health_matches "$revision"
}

check_configured_app() {
    local image=$1 revision=$2 wait_seconds=$3 rule deadline now
    rule=$(compose "$image" config --format json |
        run_budgeted jq -r '.services["agency-web"].labels["traefik.http.routers.agency-app.rule"] // ""') || return 1
    case "$rule" in
        '') return 0 ;; # An earlier five-host release can still be restored.
        'Host(`app.bapx.in`)')
            now=$(release_clock_seconds) || return 1
            deadline=$((now + wait_seconds))
            until check_app "$revision"; do
                now=$(release_clock_seconds) || return 1
                ((now < deadline)) || return 1
                budgeted_sleep 2 || return 1
            done
            ;;
        *) echo 'Unexpected first-party App router rule.' >&2; return 1 ;;
    esac
}

check_current_release() {
    local image=$1 revision=$2 hash=$3
    [[ $(file_hash "$override_file") == "$hash" ]] &&
        check_container "$image" "$revision" && check_public "$revision" &&
        check_configured_app "$image" "$revision" 0
}

abandon_pending() {
    run_budgeted rm -f -- "$pending_file"
}

restore_pending() {
    local prior config_hash revision candidate candidate_hash run attempt recorded restored_sha snapshot= remaining
    if [[ -f $state_file ]] && run_budgeted jq -e --slurpfile pending "$pending_file" '
        . as $state | $pending[0] | .rollbackRecorded != true and
            .sha == $state.sha and .image == $state.image and
            .composeSha256 == $state.composeSha256 and .run == $state.run and .attempt == $state.attempt
        ' "$state_file" >/dev/null; then
        abandon_pending
        return
    fi

    prior=$(run_budgeted jq -er '.prior.image' "$pending_file") || return 1
    config_hash=$(run_budgeted jq -er '.prior.composeSha256' "$pending_file") || return 1
    revision=$(run_budgeted jq -er '.prior.revision' "$pending_file") || return 1
    candidate=$(run_budgeted jq -er '.image' "$pending_file") || return 1
    candidate_hash=$(run_budgeted jq -er '.composeSha256' "$pending_file") || return 1
    run=$(run_budgeted jq -er '.run' "$pending_file") || return 1
    attempt=$(run_budgeted jq -er '.attempt' "$pending_file") || return 1
    recorded=$(run_budgeted jq -r '.rollbackRecorded // false' "$pending_file") || return 1
    [[ $candidate =~ $image_pattern && $candidate_hash =~ $hash_pattern &&
        $run =~ ^[0-9]+$ && $attempt =~ ^[0-9]+$ ]] || return 1
    [[ -z $revision || $revision =~ $sha_pattern ]] || return 1
    if [[ -n $config_hash ]]; then
        [[ $config_hash =~ $hash_pattern ]] || return 1
        snapshot=$(snapshot_path "$config_hash")
        [[ $(file_hash "$snapshot") == "$config_hash" ]] || return 1
    fi
    if [[ $recorded == true ]]; then
        restored_sha=$(run_budgeted jq -er '.prior.sha' "$pending_file") || return 1
        [[ -n $prior && $restored_sha =~ $sha_pattern &&
            ( -z $revision || $revision == "$restored_sha" ) ]] || return 1
    fi
    if [[ -n $prior ]]; then
        [[ -n $snapshot && ( $prior =~ $image_pattern || $prior =~ $image_id_pattern ) ]] || return 1
        install_override "$snapshot" &&
            compose "$prior" up -d --no-deps --pull never "$service" &&
            wait_for 20 check_container "$prior" "$revision" &&
            wait_for 8 check_public "$revision" &&
            check_configured_app "$prior" "$revision" 16 || return 1
    else
        local candidate_config
        candidate_config=$(snapshot_path "$candidate_hash")
        [[ $(file_hash "$candidate_config") == "$candidate_hash" ]] || return 1
        compose_with "$candidate" "$candidate_config" rm --stop --force "$service" || return 1
        remaining=$(compose_with "$candidate" "$candidate_config" ps -q "$service") || return 1
        [[ -z $remaining ]] || return 1
        install_override "$snapshot" || return 1
    fi
    if [[ $recorded == true ]]; then
        run_budgeted jq '.prior | {sha, image, composeSha256, revision, run, attempt}' \
            "$pending_file" > "$stage/last-good.json" &&
            run_budgeted mv -f -- "$stage/last-good.json" "$state_file" || return 1
    fi
    printf '%s/%s\n' "$run" "$attempt" > "$stage/failed-run" &&
        run_budgeted mv -f -- "$stage/failed-run" "$failed_file" &&
        abandon_pending || return 1
    if [[ $recorded == true ]]; then
        printf 'Restored Agency web %s as %s.\n' "$restored_sha" "$prior"
    fi
    printf 'Restored and verified the state before Public web run %s/%s.\n' "$run" "$attempt"
}

prepare_recorded_rollback() {
    local fallback hash fallback_sha fallback_revision
    fallback=$(run_budgeted jq -er '.previousImage // ""' "$state_file") || return 1
    hash=$(run_budgeted jq -er '.previousComposeSha256 // ""' "$state_file") || return 1
    [[ ( $fallback =~ $image_pattern || $fallback =~ $image_id_pattern ) && $hash =~ $hash_pattern ]] || return 1
    [[ $(file_hash "$(snapshot_path "$hash")") == "$hash" ]] || return 1
    fallback_sha=$(run_budgeted jq -er '.previousRelease.sha // ""' "$state_file") || return 1
    if [[ -z $fallback_sha ]]; then
        fallback_sha=$(run_budgeted docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$fallback") || return 1
    fi
    if ! fallback_revision=$(run_budgeted jq -er '.previousRelease.revision | strings' "$state_file"); then
        fallback_revision=$(image_health_revision "$fallback") || return 1
    fi
    [[ $fallback_sha =~ $sha_pattern && ( -z $fallback_revision || $fallback_revision == "$fallback_sha" ) ]] || return 1
    run_budgeted jq --arg fallback "$fallback" --arg hash "$hash" --arg sha "$fallback_sha" --arg revision "$fallback_revision" '
        {sha, image, composeSha256, run, attempt, rollbackRecorded: true,
         prior: {sha: $sha, image: $fallback, composeSha256: $hash, revision: $revision,
                 run: .previousRelease.run, attempt: .previousRelease.attempt}}
        ' "$state_file" > "$stage/pending.json" &&
        run_budgeted mv -f -- "$stage/pending.json" "$pending_file"
}

run_budgeted install -d -m 0700 "$state_dir"
stage=$(run_budgeted mktemp -d "$state_dir/deploy.XXXXXX")
changed=false
finish() {
    local code=$?
    trap - EXIT
    if $changed; then
        set_release_phase rollback
        printf 'Web deployment %s failed. Restoring the previous release.\n' "$sha" >&2
        if ! restore_pending; then
            echo 'Agency web rollback is pending. Rerun the Actions deploy job to retry rollback.' >&2
            code=1
        fi
    fi
    # Keep cleanup bounded as well; the private stage may contain registry
    # credentials. If the filesystem itself cannot make progress, log failure.
    if ! timeout --kill-after=2s 10s rm -rf -- "$stage"; then
        echo 'Unable to remove the private release staging directory.' >&2
        code=1
    fi
    exit "$code"
}
trap finish EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

if [[ -f $pending_file ]]; then
    set_release_phase rollback
    if ! restore_pending; then
        echo 'Agency web rollback is pending. Rerun the Actions deploy job to retry rollback.' >&2
        exit 1
    fi
    set_release_phase preparation
    require_budget || exit 1
fi

if ! verify_build; then
    printf 'Public web run %s/%s has no verified build for %s.\n' "$run_id" "$attempt" "$sha" >&2
    exit 1
fi
tip=$(main_sha)
if ! is_ancestor "$sha" "$tip"; then
    printf 'Release %s is outside current main history at %s.\n' "$sha" "$tip" >&2
    exit 1
fi
if [[ -f $failed_file && $(<"$failed_file") == "$run_id/$attempt" ]]; then
    echo 'This Public web attempt was rolled back. Rerun after correcting the failure.' >&2
    exit 1
fi

prior_image=
prior_sha=
prior_hash=
prior_revision=
prior_run=
prior_attempt=
if [[ -f $state_file ]]; then
    prior_image=$(run_budgeted jq -er '.image' "$state_file")
    prior_sha=$(run_budgeted jq -er '.sha' "$state_file")
    prior_hash=$(run_budgeted jq -er '.composeSha256 // ""' "$state_file")
    prior_run=$(run_budgeted jq -er '.run // ""' "$state_file")
    prior_attempt=$(run_budgeted jq -er '.attempt // ""' "$state_file")
    [[ ( $prior_image =~ $image_pattern || $prior_image =~ $image_id_pattern ) && $prior_sha =~ $sha_pattern ]] || exit 1
    if ! is_ancestor "$prior_sha" "$sha"; then
        printf 'Release %s would replace newer or unrelated live SHA %s.\n' "$sha" "$prior_sha" >&2
        exit 1
    fi
    if [[ -n $prior_hash ]]; then
        [[ $prior_hash =~ $hash_pattern ]] || exit 1
        prior_revision=$(run_budgeted jq -er '.revision // .sha' "$state_file")
        [[ -z $prior_revision || $prior_revision == "$prior_sha" ]] || exit 1
        if run_budgeted jq -e --arg sha "$sha" --arg run "$run_id" --arg attempt "$attempt" \
            '.sha == $sha and .run == $run and .attempt == $attempt' "$state_file" >/dev/null; then
            healthy=false
            if wait_for 3 check_current_release "$prior_image" "$prior_revision" "$prior_hash"; then
                healthy=true
            fi
            if $healthy; then
                printf 'Agency web %s is current and verified.\n' "$sha"
                exit 0
            fi
            # An exhausted preparation clock is not evidence that the current
            # release is unhealthy. Do not start a recorded rollback on that basis.
            require_budget || exit 1
            printf 'Current Agency web release %s failed verification.\n' "$sha" >&2
            if prepare_recorded_rollback; then
                changed=true
            else
                echo 'No previously verified Agency web release is available for rollback.' >&2
            fi
            exit 1
        fi
        [[ $(file_hash "$(snapshot_path "$prior_hash")") == "$prior_hash" ]] || exit 1
    else
        prior_revision=$(image_health_revision "$prior_image")
        [[ -z $prior_revision || $prior_revision == "$prior_sha" ]] || exit 1
    fi
fi

release="$stage/release"
run_budgeted gh run download "$run_id" --repo "$repo" --name agency-web-release --dir "$release"
manifest="$release/release.json"
new_config="$release/compose.web.yml"
[[ -f $manifest && ! -L $manifest && -f $new_config && ! -L $new_config ]] || exit 1
image=$(run_budgeted jq -er '.image' "$manifest")
compose_hash=$(run_budgeted jq -er '.composeSha256' "$manifest")
[[ $(run_budgeted jq -er '.sha' "$manifest") == "$sha" && $image =~ $image_pattern &&
    $compose_hash =~ $hash_pattern && $(file_hash "$new_config") == "$compose_hash" ]] || exit 1
compose_with "$image" "$new_config" config --format json |
    run_budgeted jq -e --arg service "$service" --arg image "$image" '.services[$service].image == $image' >/dev/null
save_snapshot "$new_config" "$compose_hash"
new_config=$(snapshot_path "$compose_hash")

if [[ -z $prior_image && -e $override_file ]]; then
    running=$(compose "$image" ps -q "$service")
    if [[ -n $running ]]; then
        prior_image=$(run_budgeted docker inspect --format '{{.Image}}' "$running")
        [[ $prior_image =~ $image_id_pattern ]] || exit 1
        prior_revision=$(image_health_revision "$prior_image")
    fi
fi
if [[ -z $prior_hash && -e $override_file ]]; then
    prior_hash=$(file_hash "$override_file")
    [[ $prior_hash =~ $hash_pattern ]] || exit 1
    save_snapshot "$override_file" "$prior_hash"
fi
if [[ -n $prior_image ]]; then
    [[ -n $prior_hash ]] || exit 1
    run_budgeted docker image inspect "$prior_image" >/dev/null
fi

if ! run_budgeted docker pull "$image" > "$stage/public-pull.log" 2>&1; then
    require_budget || exit 1
    echo 'Anonymous pull unavailable. Fetching the image with server registry credentials.'
    registry_config="$stage/docker"
    run_budgeted install -d -m 0700 "$registry_config"
    login=$(run_budgeted gh api user --jq .login)
    run_budgeted gh auth token | run_budgeted docker --config "$registry_config" login ghcr.io --username "$login" --password-stdin
    run_budgeted docker --config "$registry_config" pull "$image"
fi
revision=$(run_budgeted docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
if [[ $revision != "$sha" ]]; then
    printf 'Image revision does not match successful Public web SHA %s.\n' "$sha" >&2
    exit 1
fi
if ! verify_build; then
    printf 'Public web run %s/%s changed while preparing %s.\n' "$run_id" "$attempt" "$sha" >&2
    exit 1
fi
tip=$(main_sha)
if ! is_ancestor "$sha" "$tip"; then
    printf 'Release %s left main history while preparing the deployment.\n' "$sha" >&2
    exit 1
fi
if [[ $sha == "$prior_sha" && $image == "$prior_image" && $compose_hash == "$prior_hash" ]] &&
    wait_for 3 check_current_release "$image" "$sha" "$compose_hash"; then
    run_budgeted jq --arg run "$run_id" --arg attempt "$attempt" '.run = $run | .attempt = $attempt' \
        "$state_file" > "$stage/last-good.json"
    run_budgeted mv -f -- "$stage/last-good.json" "$state_file"
    printf 'Agency web %s is already live and verified.\n' "$sha"
    exit 0
fi

# Preparation must have completed within its own allocation. Only then may
# activation use the next deadline; neither phase borrows rollback time.
begin_activation || exit 1
run_budgeted jq -n --arg sha "$sha" --arg image "$image" --arg composeHash "$compose_hash" \
    --arg run "$run_id" --arg attempt "$attempt" --arg priorImage "$prior_image" \
    --arg priorSha "$prior_sha" --arg priorHash "$prior_hash" --arg priorRevision "$prior_revision" \
    --arg priorRun "$prior_run" --arg priorAttempt "$prior_attempt" \
    '{sha: $sha, image: $image, composeSha256: $composeHash, run: $run, attempt: $attempt,
      prior: {sha: $priorSha, image: $priorImage, composeSha256: $priorHash, revision: $priorRevision,
              run: $priorRun, attempt: $priorAttempt}}' > "$stage/pending.json"
run_budgeted mv -f -- "$stage/pending.json" "$pending_file"
changed=true
install_override "$new_config"
compose "$image" up -d --no-deps --pull never "$service"
wait_for 20 check_container "$image" "$sha"
wait_for 8 check_public "$sha"
# The first App release may need time for Traefik to obtain its certificate.
check_configured_app "$image" "$sha" 90
run_budgeted jq '{sha, image, composeSha256, run, attempt,
     previousImage: .prior.image, previousComposeSha256: .prior.composeSha256,
     previousRelease: (.prior | {sha, revision, run, attempt})}' \
    "$pending_file" > "$stage/last-good.json"
run_budgeted mv -f -- "$stage/last-good.json" "$state_file"
changed=false
abandon_pending
printf 'Deployed Agency web %s as %s.\n' "$sha" "$image"
