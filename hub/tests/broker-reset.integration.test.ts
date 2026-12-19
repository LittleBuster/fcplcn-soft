/** @file Opt-in restore test against the shipped Mosquitto image, with no network or host data. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test(
  'Broker reset replaces live accounts and discards retained data and offline queues, including after a crash',
  {
    skip: process.env.FCPLCN_TEST_DOCKER_BROKER !== '1',
  },
  () => {
    const deploy = new URL('../../deploy/', import.meta.url);
    const compose = readFileSync(new URL('compose.yaml', deploy), 'utf8');
    const image = /^  broker:\n    image: (eclipse-mosquitto:[\d.]+)$/m.exec(compose)?.[1];
    assert.ok(image);
    assert.match(compose, /FCPLCN_HUB_BROKER_RESET: '1'/);
    const mounts = ['run-broker.sh', 'mosquitto.conf'].flatMap((filename) => [
      '--mount',
      `type=bind,source=${fileURLToPath(new URL(filename, deploy))},target=/mosquitto/config/${filename},readonly`,
    ]);
    const result = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--pull=never',
        '--network',
        'none',
        '--user',
        '1883:1883',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges:true',
        '--tmpfs',
        '/mosquitto/auth:rw,uid=1883,gid=1883,mode=2770',
        ...mounts,
        '--entrypoint',
        '/bin/sh',
        '-i',
        image,
        '-eu',
      ],
      {
        encoding: 'utf8',
        timeout: 45000,
        input: String.raw`
cd /mosquitto/auth
printf 'user fcplcn-hub\ntopic readwrite fcplcn/#\n' > acl
touch /mosquitto/data/preserve-this-file
credentials() {
    printf 'fcplcn-hub:%s\n' "$1" > next
    mosquitto_passwd -H sha512-pbkdf2 -U next
    mv next passwords
}
start() {
    /bin/sh /mosquitto/config/run-broker.sh -c /mosquitto/config/mosquitto.conf &
    supervisor=$!
}
ready() {
    for tick in $(seq 1 100); do
        kill -0 "$supervisor"
        if [ ! -e .hub-reset ] && nc -z -w 1 127.0.0.1 1883; then return; fi
        sleep 0.1
    done
    echo 'Broker did not acknowledge the restore' >&2
    exit 1
}
publish() {
    mosquitto_pub -h 127.0.0.1 -u fcplcn-hub -P "$1" -t "$2" -q 1 -m "$3" -r
}
expect_empty() {
    status=0
    mosquitto_sub -h 127.0.0.1 -u fcplcn-hub -P "$1" -t "$2" -c -i offline -q 1 -C 1 -W 1 > /tmp/received || status=$?
    test "$status" = 27 && test ! -s /tmp/received || exit 1
}
request() {
    cat /proc/sys/kernel/random/uuid | tr -d '\n' > request
    mv request .hub-reset
}
state=fcplcn/demo/availability
command=fcplcn/demo/controllers/lights/set
credentials old-test-pass
start
ready
old=$(pidof mosquitto)
mosquitto_sub -h 127.0.0.1 -u fcplcn-hub -P old-test-pass -c -i offline -t "$command" -q 1 -E
mosquitto_pub -h 127.0.0.1 -u fcplcn-hub -P old-test-pass -t "$command" -q 1 -m queued
publish old-test-pass "$state" old
# Ordinary account reloads preserve both the broker process and the retained state.
credentials second-test-pass
kill -HUP "$supervisor"
sleep 3
test "$(pidof mosquitto)" = "$old"
test "$(mosquitto_sub -h 127.0.0.1 -u fcplcn-hub -P second-test-pass -t "$state" -C 1 -W 2)" = old
credentials new-test-pass
request
ready
test "$(pidof mosquitto)" != "$old"
if publish second-test-pass "$state" stale; then exit 1; fi
expect_empty new-test-pass "$command"
expect_empty new-test-pass "$state"
publish new-test-pass "$state" before-reboot
kill -TERM "$supervisor"
wait "$supervisor"
test -s /mosquitto/data/mosquitto.db
start
ready
test "$(mosquitto_sub -h 127.0.0.1 -u fcplcn-hub -P new-test-pass -t "$state" -C 1 -W 2)" = before-reboot
kill -TERM "$supervisor"
wait "$supervisor"
# A request that survived a power loss must be honoured before accepting clients.
request
start
ready
expect_empty new-test-pass "$state"
test -f /mosquitto/data/preserve-this-file
kill -TERM "$supervisor"
wait "$supervisor"
# Invalid restored permissions must not result in a false acknowledgement.
printf 'invalid-acl-directive\n' > acl
request
start
if wait "$supervisor"; then exit 1; fi
test -s .hub-reset
`,
      },
    );
    assert.equal(result.status, 0, [result.error, result.stdout, result.stderr].join('\n'));
  },
);
