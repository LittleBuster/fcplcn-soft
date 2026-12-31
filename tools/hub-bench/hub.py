## @file hub.py
"""Private HTTP client and post-run checks for the disposable hub only."""

import http.client
import json
import time

TYPES = (
    "sockets",
    "lights",
    "meteo",
    "thermostats",
    "security",
    "tanks",
    "irrigation",
    "leaks",
    "heating",
    "power",
)
ARCHIVE = "/var/lib/fcplcn-recordings"


## @brief Access the benchmark hub through its isolated local HTTP API.
class Hub:
    def __init__(self, port, media):
        self.port = port
        self.media = media
        self.cookie = ""
        self.ids = {}

    ## @brief Issue a request in the current benchmark session and decode its response.
    def request(self, route, body=None, method=None):
        headers = {
            "Content-Type": "application/json",
            "Cookie": self.cookie,
            "Origin": f"http://127.0.0.1:{self.port}",
        }
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=8)
        try:
            conn.request(
                method or ("GET" if body is None else "POST"),
                "/api/v1/" + route,
                None if body is None else json.dumps(body),
                headers,
            )
            response = conn.getresponse()
            if response.status >= 300:
                raise RuntimeError(f"Хаб ответил HTTP {response.status} на {route.split('/')[0]}")
            if response.getheader("set-cookie"):
                self.cookie = response.getheader("set-cookie").split(";")[0]
            return json.loads(response.read())
        finally:
            conn.close()

    ## @brief Configure one virtual camera for the selected measurement phase.
    def camera(self, number, enabled):
        return dict(
            name=f"Camera {number:02d}",
            channel="2",
            protocol="rtsp",
            host=self.media,
            username="",
            password="",
            rtspPort=8554,
            onvifPort=80,
            rtspPath=f"/c{number}/{{channel}}",
            recording=dict(enabled=enabled, folder="Archive", channel="1", retentionDays=7),
        )

    ## @brief Prepare a new benchmark hub and its test devices.
    def initialize(self):
        for _ in range(60):
            try:
                self.request("auth/login", dict(username="admin", password=""))
                break
            except (ConnectionError, http.client.HTTPException, TimeoutError):
                time.sleep(1)
        else:
            raise RuntimeError("Тестовый хаб не запустился")
        if self.request("cameras")["cameras"] or self.request("overview")["devices"]:
            raise RuntimeError("Ожидался пустой тестовый хаб")
        for i in range(1, 17):
            camera = self.request("cameras", self.camera(i, False))
            self.ids[camera["id"]] = i

    ## @brief Change recording mode for the benchmark camera set.
    def recording(self, enabled):
        cameras = self.request("cameras")["cameras"]
        if set(self.ids) != {c["id"] for c in cameras}:
            raise RuntimeError("Изменился набор камер")
        for camera in cameras:
            data = self.camera(self.ids[camera["id"]], enabled)
            data["baseRevision"] = camera["revision"]
            self.request("cameras/" + camera["id"], data, "PUT")
            time.sleep(0.21)

    ## @brief Read the current service state for the next measurement sample.
    def status(self):
        start = time.monotonic()
        cameras = self.request("cameras")["cameras"]
        hub = self.request("overview")
        devices = hub["devices"]
        fresh = dict.fromkeys(TYPES, 0)
        for dev in devices:
            for name, ctrl in {**dev["controllers"], **dev.get("monitoring", {})}.items():
                if name in fresh and ctrl.get("fresh"):
                    value = ctrl.get("data") or ctrl
                    items = value.get("items", value.get("zones"))
                    fresh[name] += (
                        len(items) if items is not None else int(bool(value.get("enabled")))
                    )
        states = [c.get("recordingStatus") or {} for c in cameras]
        return dict(
            api_ms=round((time.monotonic() - start) * 1000, 1),
            online=sum(bool(d["online"]) for d in devices),
            mqtt=hub["broker"]["connected"],
            **fresh,
            recording=sum(c.get("state") == "recording" for c in states),
            errors=sum(bool(c.get("error")) for c in states),
            published=sum(bool(c.get("lastRecordedAt")) for c in states),
        )


## @brief Check whether the expected devices and streams are available.
def healthy(row, expected):
    return (
        row["online"] == 10
        and row["mqtt"]
        and row["recording"] == expected
        and row["errors"] == 0
        and all(row[name] == 10 for name in TYPES)
    )


# Only the disposable container sees storage paths. Preserve the final short
# fragments separately and exclude them from full-fragment statistics.
PROBE = r"""
const fs = require('node:fs'), { execFileSync } = require('node:child_process');
const root = '/var/lib/fcplcn-recordings/Archive';
// An acknowledged stop can still be flushing the final segment to a slow HDD.
const cameras = fs.readdirSync(root).filter(c => /^[\da-f-]{36}$/.test(c));
const pending = () => cameras.some(c => fs.readdirSync(root+'/'+c).some(f => f.startsWith('.recording-')));
const deadline = Date.now()+60000;
while (pending()) {
  if (Date.now() > deadline) throw Error('Камеры не завершили запись за минуту');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250);
}
for (const camera of cameras) {
  const dir = root + '/' + camera;
  for (const day of fs.readdirSync(dir).filter(d => /^\d{4}-\d\d-\d\d$/.test(d))) {
    for (const f of fs.readdirSync(dir + '/' + day)) {
      const match = /^(\d+)_(\d+)_[a-f0-9]+\.ts$/.exec(f);
      if (!match) continue;
      const args = ['-v','error','-select_streams','v:0','-count_packets','-show_entries',
        'stream=codec_name,width,height,avg_frame_rate,nb_read_packets:format=duration,size',
        '-of','json',dir+'/'+day+'/'+f];
      const { streams:[s], format } = JSON.parse(execFileSync('ffprobe',args));
      console.log(JSON.stringify({ camera, start_ms:+match[1], end_ms:+match[2],
        duration:+format.duration, bytes:+format.size, codec:s.codec_name, width:s.width,
        height:s.height, fps:s.avg_frame_rate, packets:+s.nb_read_packets }));
    }
  }
}
"""


## @brief Collect the archive entries for the completed recording interval.
def archive_rows(output, ids):
    rows = []
    for line in output.splitlines():
        clip = json.loads(line)
        clip["camera"] = ids[clip["camera"]]
        clip["full"] = abs(clip["duration"] - 300) < 0.1
        rows.append(clip)
    return sorted(rows, key=lambda x: (x["camera"], x["start_ms"]))


## @brief Verify that the recorded segment can be read back after the benchmark.
def valid_archive(rows, quick):
    for camera in range(1, 17):
        parts = [r for r in rows if r["camera"] == camera]
        if not parts or (not quick and sum(r["full"] for r in parts) < 2):
            return False
        for i, r in enumerate(parts):
            if (r["codec"], r["width"], r["height"], r["fps"]) != ("hevc", 3840, 2160, "15/1"):
                return False
            if (
                not r["packets"]
                or abs(r["packets"] - r["duration"] * 15) > 0.5
                or (r["full"] and r["packets"] != 4500)
            ):
                return False
            if i and parts[i - 1]["end_ms"] != r["start_ms"]:
                return False
            if not r["full"] and i != len(parts) - 1:
                return False
    return True
