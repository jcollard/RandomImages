# Random Images

A small static page that pulls random images from [Wikimedia Commons](https://commons.wikimedia.org/),
lets you keep the ones you like (saved in your browser's localStorage), and downloads the kept
images as a zip with a CSV sheet linking each one to its Commons page, author and license.

Live: https://jcollard.github.io/RandomImages/

## Notes

- Uses the Commons API (`generator=random`, `prop=imageinfo`) with `origin=*` for CORS.
- Downloads use Wikimedia's standard thumbnail widths; full-size originals are rate limited
  by Wikimedia, so the "Original files" option falls back to 1920px when throttled.
- Random Commons files are unfiltered and may include anything.
- Each image has its own license; credit authors as the license requires (see `images.csv`).

## Run locally

```bash
python3 -m http.server 8000
```
