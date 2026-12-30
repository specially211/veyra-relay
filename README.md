---
title: Veyra Media Relay
emoji: 🚗
colorFrom: red
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
---

# Veyra Media Relay

Gratis MPEG-TS (`video/mp2t`) & fMP4 streaming relay voor Veyra Cockpit (YouTube + IPTV VOD), gebouwd met `yt-dlp`, `bgutil-ytdlp-pot-provider` en `ffmpeg`.

## Endpoints
- `GET /health` of `GET /api/relay?type=health`
- `GET /api/relay?type=youtube&format=ts&videoId=<11-char-id>`
- `GET /api/relay?type=vod&format=ts&url=<encoded-url>`

## Optionele YouTube Cookies Secret
Als YouTube om inlogbevestiging vraagt op een datacenter-IP, voeg een **Secret** toe in **Space Settings -> Variables and secrets**:
- Naam: `YT_COOKIES_TXT` (plak de inhoud van een Netscape `cookies.txt` van een apart YouTube-account).
