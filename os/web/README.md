# Webassembly

## Installation

Install the emscripten version from `.github/workflows/ci-build-web.yml` (`EMSDK_VERSION`), the single source of truth. `./os/web/emsdk-version.sh` prints it; the docker commands below use it (run them from the repo root).

## Build

Follow each step:

### Build static web files

```bash
mkdir build
cd build
emcmake cmake .. -DCMAKE_BUILD_TYPE="Release"
emmake make VERBOSE=1
cd web
```

Or alternatively using docker (no need to install emscipten)

```bash
# Release build
docker run --rm --user $(id -u):$(id -g) -v $(pwd):$(pwd) -w $(pwd) "emscripten/emsdk:$(./os/web/emsdk-version.sh)" sh -c 'mkdir -p build && cd build && export SOURCE_MAP_BASE=https://fallout-nevada.ru/ && export EM_CACHE=$(pwd)/build/emcache &&  emcmake cmake -DCMAKE_BUILD_TYPE="Release" ../ && emmake make VERBOSE=1 -j 8'

# Debug build
docker run --rm --user $(id -u):$(id -g) -v $(pwd):$(pwd) -w $(pwd) "emscripten/emsdk:$(./os/web/emsdk-version.sh)" sh -c 'mkdir -p build && cd build && export EM_CACHE=$(pwd)/build/emcache-debug &&  emcmake cmake -DCMAKE_BUILD_TYPE="Debug" ../ && emmake make VERBOSE=1 -j 8'

```

### Copy game data

Create a `game` subfolder and copy each game folder there (for example `build/web/game/FalloutNevada/`)

### Update games configuration

Update `build/web/config.js` and add your games there

### (optional) Unpack game data

Due to async loading it is recommended to unpack game data. https://github.com/falltergeist/dat-unpacker.git can be used for this:

```sh
for f in master.dat critter.dat patch001.dat; do
  test -f $f && echo $f && mkdir $f.dir && dat-unpacker -s $f -d $f.dir && rm $f && mv $f.dir $f && echo "ok"
done
```

### Change line endings in text files (if .dat files were unpacked)

We aware of some issues with text files with CLRF line endings:

```bash
# This might cause game to have incompatible save game format due to wrong global vars count
dos2unix master.dat/data/VAULT13.GAM

# This fixes no sound effects issue
dos2unix master.dat/sound/SFX/SNDLIST.LST

# This fixes issue with death scene subtitles
dos2unix master.dat/data/enddeath.txt

```

This bash code replaces CLRF endings in all text files:

```bash
find . -iname "*.lst" | while read f ; do dos2unix "$f"; done
find . -iname "*.txt" | while read f ; do dos2unix "$f"; done
find . -iname "*.gam" | while read f ; do dos2unix "$f"; done
find . -iname "*.msg" | while read f ; do dos2unix "$f"; done
find . -iname "*.cfg" | while read f ; do dos2unix "$f"; done
# find . -iname "*.pal" | while read f ; do dos2unix "$f"; done

```

TODO: Fix this bash snippet, it does not work if file name have "(" character

### Add empty files to keep empty folders

This is a simple workaround for `asyncfetchfs` because it ignores empty folders. Just do this:

```bash
test -d data/SAVEGAME || mkdir data/SAVEGAME
test -d data/MAPS || mkdir data/MAPS
touch data/SAVEGAME/.empty
touch data/MAPS/.empty
touch data/proto/items/.empty
touch data/proto/critters/.empty
```

### Create files index

This list is used by `asyncfetchfs`

```bash
cd build/web/game/FalloutOfNevada
find . -type f -printf '%s ' -exec sha256sum "{}" \; > index.txt
```

Do not forget to re-generate list if game files are changed, for example patch is applied or configuration is updated.

### (Optional) Compress game data

In order to reduce game size we compress each file separately using ordinary `gz`:

```bash
cd build/web/game/FalloutOfNevada
gzip -v -r --best .
# Or alternatively
pigz -v -r --best .
```

If you do not want to compress game files then change `useGzip` option in `config.js`

### Done!

Check that everything works by starting web server and opening webpage:

```
npx http-server .
```

## URL options

The hash selects the menu language or game:

| Hash                   | Behavior                                                                      |
| ---------------------- | ----------------------------------------------------------------------------- |
| Empty or unknown       | Select Russian or English from the browser language.                          |
| `#/ru`, `#/en`         | Show the selected language's games, with the first version of each game type. |
| `#/ru/all`, `#/en/all` | Show all configured versions in that language.                                |
| `#/<folder>`           | Show one game, using its configured language (`folder` from `config.mjs`).    |

The query options, placed before the hash, for example:

```text
http://localhost:8080/?scan-unimplemented=1&window=1&mouse_lock=0#/FalloutOfNevada
```

- `?scan-unimplemented=1` — pass `--scan-unimplemented` to the engine instead
  of starting the game; the scan output goes to the browser console.
- `?window=1` — do not go fullscreen, stay in a regular browser window
  (`window=0` forces the usual fullscreen launch).
- `?mouse_lock=0` — do not capture the mouse: no browser pointer lock and
  `mouse_lock=0` in the generated `fallout2.cfg` (`mouse_lock=1` captures as
  usual).
- `?debug_logs=1` — enable log collection and the **Скопировать логи** /
  **Скачать логи** buttons in any build, including beta/production (`debug_logs=0` disables both).
  Without this parameter, logs are enabled in Debug and disabled in Release
  builds, including beta/production. Place it before the hash, for example:
  `https://fallout-nevada.ru/?debug_logs=1#/FalloutRedwellDemoRus`.

## Notes

When log collection is enabled, a small **Скопировать логи** button appears in
the top-right corner, including in fullscreen. It captures the application's
console messages and uncaught JavaScript/resource errors from startup, and
includes the engine's current `debug.log` when exported. Up to 1 MiB of UTF-8 text is copied to the
clipboard; larger logs, or clipboard failures, download a `.log` file instead.
Logs stay in memory for the current page session, survive closing DevTools,
and are lost on page reload or a tab crash. Browser-internal DevTools messages
(such as network/CORS diagnostics) are not exposed to page JavaScript.

I had an issue with some hosting due to incorrect permissions on game data. Solved via:

```
find game -type d -exec chmod 755 {} \;
find game -type f -exec chmod 644 {} \;
```

## Fallout: Nevada notes

### Add ddraw.ini config

```ini
[Misc]
MaleStartModel=hmjmps
FemaleStartModel=hfjmps

StartYear=2140
StartMonth=9
StartDay=10

; This is really huge timer so those events will never appear
MovieTimer_artimer1=36000
MovieTimer_artimer2=36030
MovieTimer_artimer3=36060
MovieTimer_artimer4=36090

```

### Add missing script file for Nevada 1.00-1.02

Fallout Nevada have issue in Zone 51 - there is no file `NCStrZxB.int`. Original game complains about missing file but works, this implementation crashes (as for me this is better behavior rather that silently ignore error). To fix this just add this file:

```sh
echo '8002c00100000012800dc001000000dc80048010801a8020801a8021801a
8022801a8023802480258026000000040000000600000000000000000000
0000000000ee0000000000000018000000000000000000000000000000ee
000000000000002000000000000000000000000000000108000000000000
003600000000000000000000000000000124000000000000004200102e2e
2e2e2e2e2e2e2e2e2e2e2e2e000000067374617274000014646573637269
7074696f6e5f705f70726f63000000106c6f6f6b5f61745f705f70726f63
0000ffffffffffffffff802cc001000000008003c001000000ee8004802b
c00100000000800d8019802a8029800c801c802a8029801c802b80b9c001
00000000800d8019802a8029800c801c802a8029801c802b80b9c0010000
0000800d8019802a8029800c801c802a8029801c' | xxd -r -p > master.dat/scripts/NCStrZxB.int
```
