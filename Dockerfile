FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-pip ca-certificates git \
  && rm -rf /var/lib/apt/lists/* \
  && pip3 install --break-system-packages --no-cache-dir -U "yt-dlp[default]" curl-cffi bgutil-ytdlp-pot-provider

# Build Brainicism bgutil PO-Token HTTP server (runs on 127.0.0.1:4416 alongside server.js)
RUN mkdir -p /opt/bgutil \
  && (git clone --depth 1 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil/repo \
      && cd /opt/bgutil/repo/server \
      && npm install \
      && npx tsc \
      && echo "BGUTIL_READY") || echo "BGUTIL_SKIPPED"

RUN useradd -m -u 1000 user
WORKDIR /app
COPY --chown=user:user package.json server.js ./

USER user
ENV HOME=/home/user
ENV PORT=10000
EXPOSE 10000

CMD ["sh", "-c", "if [ -f /opt/bgutil/repo/server/build/main.js ]; then node /opt/bgutil/repo/server/build/main.js --port 4416 & fi; exec node /app/server.js"]
