# Public Video Architect server: web UI, REST API and remote MCP (for Grok / Claude chat connectors).
#   docker build -t video-architect .
#   docker run -p 8080:8080 -v va-data:/data -e GEMINI_API_KEY=… -e API_TOKEN=… -e APP_URL=https://your-host video-architect
FROM node:22-bookworm-slim

# ffmpeg renders, espeak-ng is the fallback voice, fonts for title cards.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg espeak-ng fonts-dejavu-core ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build
# yt-dlp pulls YouTube clips (YouTube may still refuse cloud addresses).
RUN VA_HOME=/opt/video-architect npx tsx server/cli.ts install-ytdlp

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    VA_HOME=/data \
    TRUST_PROXY=true \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    YTDLP_PATH=/opt/video-architect/bin/yt-dlp
VOLUME ["/data"]
EXPOSE 8080
CMD ["npx", "tsx", "server/index.ts"]
