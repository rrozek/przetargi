# Brand fonts

Served by the app at `/fonts/<file>` (`src/server.ts`, the `/fonts/:name` route, from `FONTS` in `src/web.ts`) with a
year-long immutable cache, so the pages load no outside resource (their CSP has `font-src 'self'`). The auth service's
pages (`auth/src/pages.mjs`) are on the same origin behind the proxy and use the same URLs. A changed font gets a new
file name; never replace a file in place.

Only the Latin and Latin Extended ranges (Polish diacritics), and only the weights the pages use. All three families
are under the SIL Open Font License 1.1: `OFL-Fraunces.txt`, `OFL-IBMPlex.txt` (Reserved Font Name "Plex", so its
files below are IBM's own, unmodified).

| File | Source | SHA-256 |
|---|---|---|
| `Fraunces-SemiBold.woff2` | instance wght=600 opsz=72 SOFT=0 WONK=0, subset (below) | `d4bb1f780054a2a5dab34fae6147a0d5a24564c86b8822729de7051e8adb803d` |
| `Fraunces-ExtraBold.woff2` | instance wght=800 opsz=72 SOFT=0 WONK=0, subset | `81e6a7fd62a7ffa54b57d1964c23eec34b957aa4afbbb53c68b3e9e52955edc1` |
| `Fraunces-Italic.woff2` | instance of the italic, wght=400 opsz=24 SOFT=0 WONK=0, subset | `20a88e77cdedc4f94fca4ce00a3a11403e90b3cc6f192034e40e44ece386e9b8` |
| `IBMPlexSans-Regular-Latin1.woff2` | `ibm-plex-sans/fonts/split/woff2/`, unmodified | `bdb53f2af84b15e0a742428f5e199dacc3e6fd60776f0aebd9f700e2c97c960f` |
| `IBMPlexSans-Regular-Latin2.woff2` | same | `2fac6fc2f7e8436eee0d86a14f753e0382f27cb303eda6e92c247b9ffde2c52d` |
| `IBMPlexSans-SemiBold-Latin1.woff2` | same | `8251b7fc61b580c2f52550fa69b3c49fb94fc333815ad301ca6b1f6d15420f85` |
| `IBMPlexSans-SemiBold-Latin2.woff2` | same | `d32864469edfe58b5f5b5b4d8a31a80779a93a26fddb545b60a0774291a98df5` |
| `IBMPlexMono-Medium-Latin1.woff2` | `ibm-plex-mono/fonts/split/woff2/`, unmodified | `41201b658a328b9d00368215c2f1102770f80b15952ab82631e4006255e6365d` |
| `IBMPlexMono-Medium-Latin2.woff2` | same | `86208dbe8e00256a77bc3edd09aa6a584b0da393caa1fb200d44eac1d578512c` |

Upstream files:

- Fraunces: the Google Fonts repository at commit `1179807583d55291a13604e30b6affd988d08bb4`,
  `ofl/fraunces/Fraunces[SOFT,WONK,opsz,wght].ttf` (SHA-256
  `177ff6c0f14e5550a3c624247cd1189611d4eb65d000b14944c63d967958abbb`),
  `ofl/fraunces/Fraunces-Italic[SOFT,WONK,opsz,wght].ttf` (`b24448c43702fac4ee856781d461a0dfba8d8e594b6e8e190234b75fed2c0e01`)
  and `ofl/fraunces/OFL.txt`.
- IBM Plex Sans: GitHub release `@ibm/plex-sans@1.3.6` of IBM/plex, `ibm-plex-sans.zip`
  (`a52bd405930040a6bfdb5c8aff67f1b7205538999986e2186d8f8895ca6a5de1`); `OFL-IBMPlex.txt` is its `LICENSE.txt`.
- IBM Plex Mono: release `@ibm/plex-mono@2.5.0`, `ibm-plex-mono.zip`
  (`6d23f01257663d8cc49a0d64c22ced630b79e0e2a0ac08a0da86e9a38bbc481c`); its `LICENSE.txt` is the same file.

The Fraunces instances, with fontTools 4.69.1 and brotli:

```sh
U="U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD,U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+20A0-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF"
fonttools varLib.instancer 'Fraunces[SOFT,WONK,opsz,wght].ttf' wght=600 opsz=72 SOFT=0 WONK=0 -o semibold.ttf
pyftsubset semibold.ttf --unicodes="$U" --layout-features='*' --flavor=woff2 --output-file=Fraunces-SemiBold.woff2
# likewise wght=800 -> Fraunces-ExtraBold.woff2; the italic file, wght=400 opsz=24 -> Fraunces-Italic.woff2
```
