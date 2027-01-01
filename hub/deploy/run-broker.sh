#!/bin/sh
## @file run-broker.sh
# @brief Derive the live broker configuration on both Linux and Docker Desktop.
set -eu
umask 077

auth_dir=/mosquitto/auth
runtime_dir=/tmp/fcplcn-auth
hub_user=${FCPLCN_HUB_MQTT_USERNAME:-fcplcn-hub}
if [ "$(stat -c '%a' "$auth_dir")" != 2770 ] && ! chmod 2770 "$auth_dir"; then
    printf '%s\n' 'Cannot enable account provisioning on the MQTT auth directory.' >&2
fi
mkdir -p "$runtime_dir"
rm -f "$runtime_dir/current" "$runtime_dir/next"
rm -rf "$runtime_dir"/snapshot.*

auth_revision() {
    stat -c '%i:%s:%y' "$auth_dir/passwords" "$auth_dir/acl"
}

shared_record() {
    # Legacy brokers ignore the marker. Activate only one well-formed record
    # without a collision with an active account in the same snapshot.
    awk -F: '
        /^# fcplcn-shared-account:/ {
            seen++
            name = $2
            record = $3
            split(record, hash, /[$]/)
            if (NF != 3 || name !~ /^[A-Za-z0-9_-]+$/ || length(name) > 64 ||
                record !~ /^[$]7[$][0-9]+[$][A-Za-z0-9+\/]+[$][A-Za-z0-9+\/]+==$/ ||
                hash[3] < 1 || hash[3] > 200000 || length(hash[4]) != 16 || length(hash[5]) != 88)
                invalid = 1
        }
        $0 !~ /^#/ && NF > 1 {
            username = $1
            sub(/^[[:space:]]+/, "", username)
            sub(/[[:space:]]+$/, "", username)
            active[username] = 1
        }
        END {
            if (invalid || seen > 1 || (seen && name in active)) exit 1
            if (seen) print name ":" record
        }
    ' "$1"
}

shared_acl() {
    # Pattern ACLs apply globally in Mosquitto. Generate explicit grants only
    # for the shared account, leaving the individual %u grants intact.
    awk -v username="$1" '
        $1 == "user" && $2 == username { collision = 1 }
        $1 == "pattern" && ($2 == "read" || $2 == "write") && NF == 3 && $3 ~ /^fcplcn\/%u\// {
            topic = $3
            sub(/^fcplcn\/%u\//, "fcplcn/+/", topic)
            rule[++count] = "topic " $2 " " topic
        }
        { print }
        END {
            if (collision || !count) exit 1
            print "\n# Shared PLC account."
            print "user " username
            for (i = 1; i <= count; i++) print rule[i]
        }
    ' "$2"
}

active_snapshot=''
previous_snapshot=''
stage_auth() {
    staged=$(mktemp -d "$runtime_dir/snapshot.XXXXXX") || return 1
    # Supply new protocol grants when upgrading an installation with an old ACL.
    # Keep its persisted file intact and derive grants before translating shared accounts.
    if ! cp "$auth_dir/passwords" "$staged/passwords" ||
        ! awk -v hub="$hub_user" '
            function ensure(kind, action, topic, user) {
                if (!((kind, action, topic, user) in grants)) print kind, action, topic
            }
            FNR == NR {
                if ($1 == "user") account = $2
                grants[$1, $2, $3, $1 == "topic" ? account : ""] = 1
                next
            }
            FNR == 1 {
                ensure("pattern", "write", "fcplcn/%u/thermostat-temperature/source", "")
                ensure("pattern", "write", "fcplcn/%u/thermostat-temperature/request", "")
                ensure("pattern", "read", "fcplcn/%u/thermostat-temperature/reply", "")
                ensure("pattern", "write", "fcplcn/%u/boiler-power/source", "")
                ensure("pattern", "write", "fcplcn/%u/boiler-power/request", "")
                ensure("pattern", "read", "fcplcn/%u/boiler-power/reply", "")
                ensure("pattern", "write", "fcplcn/%u/controllers/buttons/press", "")
                ensure("pattern", "write", "fcplcn/%u/controllers/buttons/catalogue/request", "")
                ensure("pattern", "read", "fcplcn/%u/controllers/buttons/catalogue", "")
                ensure("pattern", "read", "fcplcn/hub/status/request", "")
            }
            { print }
            $1 == "user" && $2 == hub {
                print "topic write fcplcn/+/availability"
                print "topic write fcplcn/+/system/status"
                print "topic write fcplcn/+/controllers/+/status"
                ensure("topic", "read", "fcplcn/+/thermostat-temperature/source", hub)
                ensure("topic", "read", "fcplcn/+/thermostat-temperature/request", hub)
                ensure("topic", "write", "fcplcn/+/thermostat-temperature/reply", hub)
                ensure("topic", "read", "fcplcn/+/boiler-power/source", hub)
                ensure("topic", "read", "fcplcn/+/boiler-power/request", hub)
                ensure("topic", "write", "fcplcn/+/boiler-power/reply", hub)
                ensure("topic", "read", "fcplcn/+/controllers/buttons/press", hub)
                ensure("topic", "read", "fcplcn/+/controllers/buttons/catalogue/request", hub)
                ensure("topic", "write", "fcplcn/+/controllers/buttons/catalogue", hub)
                ensure("topic", "write", "fcplcn/hub/status/request", hub)
            }
        ' "$auth_dir/acl" "$auth_dir/acl" > "$staged/acl"; then
        rm -rf "$staged"
        return 1
    fi
    if ! shared=$(shared_record "$staged/passwords"); then
        printf '%s\n' 'Ignoring invalid shared PLC account metadata.' >&2
    elif [ -n "$shared" ]; then
        if shared_acl "${shared%%:*}" "$staged/acl" > "$staged/acl.shared"; then
            if ! mv "$staged/acl.shared" "$staged/acl" ||
                ! printf '\n%s\n' "$shared" >> "$staged/passwords"; then
                rm -rf "$staged"
                return 1
            fi
        else
            printf '%s\n' 'Ignoring invalid shared PLC account permissions.' >&2
            rm -f "$staged/acl.shared"
        fi
    fi
    if ! ln -s "$staged" "$runtime_dir/next" || ! mv -Tf "$runtime_dir/next" "$runtime_dir/current"; then
        rm -f "$runtime_dir/next"
        rm -rf "$staged"
        return 1
    fi
    if [ -n "$previous_snapshot" ]; then
        rm -rf "$previous_snapshot"
    fi
    previous_snapshot=$active_snapshot
    active_snapshot=$staged
}

reset_file=$auth_dir/.hub-reset
broker_pid=''
force=0
stop_broker() {
    if [ -n "$broker_pid" ]; then
        kill -TERM "$broker_pid" 2>/dev/null || :
        # A manual HUP can interrupt wait. Do not remove the persistence file
        # while Mosquitto may still be saving its final snapshot on shutdown.
        while kill -0 "$broker_pid" 2>/dev/null; do
            wait "$broker_pid" || :
        done
        broker_pid=''
    fi
}
stop() {
    trap '' TERM INT HUP
    stop_broker
    exit 0
}
can_reload() {
    # The SIGHUP bit is the least significant bit in Linux's caught-signal mask.
    [ -n "$broker_pid" ] && grep -q '^SigCgt:[[:space:]]*[0-9a-fA-F]*[13579bBdDfF]$' \
        "/proc/$broker_pid/status" 2>/dev/null
}
trap stop TERM INT
trap 'force=1' HUP

while :; do
    # The hub writes this request last, after atomically installing both account
    # files. A crash before acknowledgement leaves the request for the next boot.
    reset_id=''
    if [ -e "$reset_file" ] || [ -L "$reset_file" ]; then
        if [ ! -f "$reset_file" ] || [ -L "$reset_file" ] ||
            [ "$(stat -c '%s' "$reset_file")" != 36 ] ||
            ! grep -Eq '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' "$reset_file"; then
            printf '%s\n' 'Invalid MQTT reset request. Broker remains stopped.' >&2
            exit 1
        fi
        reset_id=$(cat "$reset_file")
        # Clear retained states, queued messages and persistent sessions together.
        for file in /mosquitto/data/mosquitto.db /mosquitto/data/mosquitto.db.new; do
            if [ -e "$file" ] || [ -L "$file" ]; then unlink "$file"; fi
        done
        sync /mosquitto/data
    fi

    previous=$(auth_revision)
    stage_auth
    /usr/sbin/mosquitto "$@" &
    broker_pid=$!
    ready=0
    while kill -0 "$broker_pid" 2>/dev/null; do
        # Mosquitto opens the listener before installing its signal handlers.
        if [ "$ready" = 0 ] && can_reload; then ready=1; fi
        if [ -n "$reset_id" ]; then
            if [ "$ready" = 1 ] && nc -z -w 1 127.0.0.1 1883; then
                # Never acknowledge a different request that arrived during startup.
                [ "$(cat "$reset_file")" = "$reset_id" ] || break
                unlink "$reset_file"
                sync "$auth_dir"
                reset_id=''
            fi
        elif [ -e "$reset_file" ] || [ -L "$reset_file" ]; then
            break
        elif [ "$ready" = 1 ] && current=$(auth_revision 2>/dev/null) &&
            { [ "$previous" != "$current" ] || [ "$force" = 1 ]; }; then
            force=0
            if stage_auth; then
                kill -HUP "$broker_pid" 2>/dev/null || :
                previous=$current
            fi
        fi
        sleep 1
    done
    if ! kill -0 "$broker_pid" 2>/dev/null; then
        # Preserve unexpected startup failures for the container restart policy.
        status=0
        wait "$broker_pid" || status=$?
        exit "$status"
    fi
    stop_broker
done
