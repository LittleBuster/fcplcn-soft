#!/bin/bash
## @file publish.sh
# @brief Run only inside the disposable hub image. Bash's wait -n detects any dead publisher.
if [ -z "${BASH_VERSION:-}" ]; then exec /bin/bash "$0" "$@"; fi
set -eu
cd "$(mktemp -d /tmp/cameras.XXXXXXXX)"
trap 'jobs -pr | xargs -r kill 2>/dev/null || true' EXIT
trap 'exit 143' TERM INT

# Encode once, before sampling. Drop the first three GOPs as the rate control settles.
make_clip() {
    local name=$1 size=$2 codec=$3 rate=$4 buffer=$5
    shift 5
    ffmpeg -nostdin -v error -f lavfi -i "testsrc2=size=$size:rate=15" -t 18 \
        -pix_fmt yuv420p -g 15 -bf 0 -b:v "${rate}k" -minrate "${rate}k" -maxrate "${rate}k" \
        -bufsize "${buffer}k" -an "$@" "$name-raw.mp4"
    ffmpeg -nostdin -v error -ss 3 -i "$name-raw.mp4" -map 0:v:0 -c:v copy "$name.mp4"
    ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height,avg_frame_rate,nb_frames,bit_rate:format=size \
        -of json "$name.mp4" > "$name.json"
    node - "$name" "$size" "$codec" "$rate" <<'JS'
const [name, size, codec, rate] = process.argv.slice(2);
const { streams: [s], format } = require(process.cwd() + '/' + name + '.json');
console.log(name, s.codec_name, s.width + 'x' + s.height, s.bit_rate, 'bit/s', format.size, 'bytes');
if (s.codec_name !== codec || s.width + 'x' + s.height !== size ||
    s.avg_frame_rate !== '15/1' || Number(s.nb_frames) !== 225 ||
    !(Math.abs(s.bit_rate / (rate * 1000) - 1) < 0.02)) {
  throw new Error('Параметры тестового видео не соответствуют профилю');
}
JS
}

make_clip main 3840x2160 hevc 12000 6000 -c:v libx265 -preset ultrafast -tag:v hvc1 \
    -x265-params 'log-level=error:strict-cbr=1:hrd=1:keyint=15:min-keyint=15:scenecut=0:open-gop=0:bframes=0:repeat-headers=1:frame-threads=3:pools=none:vbv-init=0.8'
make_clip sub 1280x720 h264 2000 1400 -c:v libx264 -preset veryfast -profile:v main \
    -x264-params 'nal-hrd=cbr:force-cfr=1:keyint=15:min-keyint=15:scenecut=0:bframes=0'

publish() {
    ffmpeg -nostdin -v error -stream_loop -1 -re -i "$1.mp4" -map 0:v:0 -an -c:v copy \
        -rtsp_transport tcp -f rtsp "rtsp://media:8554/$2" &
}
for camera in {1..16}; do
    publish main "c$camera/1"
    publish sub "c$camera/2"
    sleep 0.222
done
if [ "$(jobs -pr | wc -l)" -eq 32 ]; then
    echo PUBLISHERS_READY
    wait -n || true
fi
echo 'Прервалась передача тестового видео' >&2
exit 1
