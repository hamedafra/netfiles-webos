#!/bin/sh
# Builds the demo media library used for README screenshots.
#   tools/demo/make-demo.sh <output-dir>
# Uses the Blender Foundation open movies (CC BY 3.0): trailers of Big Buck Bunny
# and Sintel are downloaded; the other titles are empty placeholder files.
set -e
OUT=${1:?output dir}
SRC="$OUT/.src"
mkdir -p "$SRC"
[ -f "$SRC/bbb.mov" ] || curl -sL -o "$SRC/bbb.mov" https://download.blender.org/peach/trailer/trailer_1080p.mov
[ -f "$SRC/sintel.mp4" ] || curl -sL -o "$SRC/sintel.mp4" https://download.blender.org/durian/trailer/sintel_trailer-1080p.mp4

NAS="$OUT/nas"
M="$NAS/Movies"
mkdir -p "$M/Big Buck Bunny (2008)" "$NAS/Photos/Big Buck Bunny" "$NAS/Photos/Sintel" "$NAS/Music" "$NAS/Documents" "$NAS/مستندها" "$NAS/TV Shows/Agent 327/Season 1"
ff() { ffmpeg -nostdin -loglevel error -y "$@"; }
ff -i "$SRC/bbb.mov" -c copy -movflags +faststart "$M/Big Buck Bunny (2008)/Big Buck Bunny (2008).mp4"
ff -i "$SRC/sintel.mp4" -c copy -movflags +faststart "$M/Sintel (2010).mp4"

cat > "$M/Big Buck Bunny (2008)/Big Buck Bunny (2008).en.srt" <<'SRT'
1
00:00:00,500 --> 00:00:14,000
A peaceful morning in the meadow…

2
00:00:14,000 --> 00:00:32,000
…until three bullies pick the wrong rabbit.
SRT
cat > "$M/Sintel (2010).en.srt" <<'SRT'
1
00:00:01,000 --> 00:00:52,000
She searched the whole world for her little dragon.
SRT
cat > "$M/Sintel (2010).fa.srt" <<'SRT'
1
00:00:01,000 --> 00:00:52,000
او همهٔ دنیا را برای پیدا کردن اژدهای کوچکش گشت.
SRT

# Other Blender open movies as placeholders with realistic sizes (sparse files).
for f in "Tears of Steel (2012).mkv:2147483648" "Elephants Dream (2006).mp4:1395864371" "Cosmos Laundromat (2015).mkv:1825361100" \
         "Spring (2019).mp4:912680550" "Coffee Run (2020).mp4:209715200" "Sprite Fright (2021).mkv:1503238553" "Charge (2022).mp4:1288490188"; do
  name=${f%%:*}; size=${f##*:}
  : > "$M/$name"; truncate -s "$size" "$M/$name" 2>/dev/null || mkfile -n "$size" "$M/$name"
done
for e in 1 2 3; do : > "$NAS/TV Shows/Agent 327/Season 1/Agent 327 - S01E0$e.mkv"; truncate -s $((700000000 + e * 31000000)) "$NAS/TV Shows/Agent 327/Season 1/Agent 327 - S01E0$e.mkv"; done

# Stills for the Photos folder.
i=1
for t in 5.5 10 15.5 16.5 19.5 21.5 25.5 26.5; do ff -ss $t -i "$SRC/bbb.mov" -frames:v 1 -vf format=yuvj420p -q:v 3 "$NAS/Photos/Big Buck Bunny/Big Buck Bunny $(printf %02d $i).jpg"; i=$((i+1)); done
i=1
for t in 3 8 14 20 27 33 40 47; do ff -ss $t -i "$SRC/sintel.mp4" -frames:v 1 -vf format=yuvj420p -q:v 3 "$NAS/Photos/Sintel/Sintel $(printf %02d $i).jpg"; i=$((i+1)); done
cp "$NAS/Photos/Big Buck Bunny/Big Buck Bunny 03.jpg" "$NAS/Photos/Meadow.jpg"
cp "$NAS/Photos/Sintel/Sintel 05.jpg" "$NAS/Photos/Snow.jpg"

# Music: short generated tones (placeholders).
n=1
for f in 220 247 262 294 330; do ff -f lavfi -i "sine=frequency=$f:duration=20" -b:a 128k "$NAS/Music/Demo Track $(printf %02d $n).mp3"; n=$((n+1)); done

printf 'Netfiles demo library.\nMovies: Blender Foundation open movies (CC BY 3.0), www.blender.org\n' > "$NAS/Documents/Read me.txt"
printf 'Shopping list\n- milk\n- bread\n' > "$NAS/Documents/Notes.txt"
: > "$NAS/مستندها/طبیعت.mkv"; truncate -s 734003200 "$NAS/مستندها/طبیعت.mkv"
: > "$NAS/مستندها/فضا.mp4"; truncate -s 1048576000 "$NAS/مستندها/فضا.mp4"
# Realistic dates: each film at its release, the rest spread over recent months.
stamp() { touch -t "$1" "$2"; }
stamp 200805300900 "$M/Big Buck Bunny (2008)/Big Buck Bunny (2008).mp4"; stamp 200805300900 "$M/Big Buck Bunny (2008)/Big Buck Bunny (2008).en.srt"; stamp 200805300900 "$M/Big Buck Bunny (2008)"
stamp 201009271200 "$M/Sintel (2010).mp4"; stamp 201009271200 "$M/Sintel (2010).en.srt"; stamp 201009271200 "$M/Sintel (2010).fa.srt"
stamp 201209261800 "$M/Tears of Steel (2012).mkv"; stamp 200603241000 "$M/Elephants Dream (2006).mp4"; stamp 201508101400 "$M/Cosmos Laundromat (2015).mkv"
stamp 201904041100 "$M/Spring (2019).mp4"; stamp 202005291600 "$M/Coffee Run (2020).mp4"; stamp 202110291900 "$M/Sprite Fright (2021).mkv"; stamp 202206282000 "$M/Charge (2022).mp4"
find "$NAS/Photos" -type f -exec touch -t 202607141030 {} +; find "$NAS/Music" -type f -exec touch -t 202603021215 {} +
find "$NAS/Documents" "$NAS/TV Shows" "$NAS/مستندها" -type f -exec touch -t 202609180900 {} +
for d in "$M" "$NAS/Photos" "$NAS/Photos/Big Buck Bunny" "$NAS/Photos/Sintel" "$NAS/Music" "$NAS/Documents" "$NAS/مستندها" "$NAS/TV Shows" "$NAS/TV Shows/Agent 327" "$NAS/TV Shows/Agent 327/Season 1"; do touch -t 202610050800 "$d"; done
echo "demo library ready in $NAS"
