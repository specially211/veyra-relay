FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-pip ca-certificates git curl unzip \
  && rm -rf /var/lib/apt/lists/* \
  && pip3 install --break-system-packages --no-cache-dir -U "yt-dlp[default]" curl-cffi bgutil-ytdlp-pot-provider

# Install usque (userspace Cloudflare WARP MASQUE HTTP/2 proxy — zero root, zero /dev/net/tun)
RUN curl -fsSL https://github.com/Diniboy1123/usque/releases/download/v5.0.0/usque_5.0.0_linux_amd64.zip -o /tmp/usque.zip \
  && unzip -q /tmp/usque.zip -d /tmp/usque \
  && find /tmp/usque -type f -name usque -exec mv {} /usr/local/bin/usque \; \
  && chmod +x /usr/local/bin/usque \
  && rm -rf /tmp/usque /tmp/usque.zip

# Build Brainicism bgutil PO-Token HTTP server (runs on 127.0.0.1:4416 alongside server.js)
RUN mkdir -p /opt/bgutil \
  && (git clone --depth 1 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil/repo \
      && cd /opt/bgutil/repo/server \
      && npm install \
      && npx tsc \
      && echo "BGUTIL_READY") || echo "BGUTIL_SKIPPED"

WORKDIR /app
RUN chown node:node /app
COPY --chown=node:node package.json server.js ./

USER node
ENV HOME=/home/node
ENV PORT=10000
EXPOSE 10000

CMD ["sh", "-c", "if [ -x /usr/local/bin/usque ]; then ( ( [ -f /tmp/usque.json ] || usque register --accept-tos -c /tmp/usque.json ) && exec usque http-proxy -c /tmp/usque.json -b 127.0.0.1 -p 8118 --http2 ) & fi; if [ -f /opt/bgutil/repo/server/build/main.js ]; then node /opt/bgutil/repo/server/build/main.js --port 4416 & fi; exec node /app/server.js"]
