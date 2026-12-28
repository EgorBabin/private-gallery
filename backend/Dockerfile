# Shared image for backend and photo-worker (see docker-compose.yaml).
# Alpine (musl) keeps the image compact and avoids glibc memory fragmentation in sharp.
FROM node:24-alpine3.22

# Media format decoders/transcoders not built into sharp:
#   libheif-tools -> heif-dec: iPhone HEIC/HEIF (HEVC via libde265)
#   libraw-tools  -> dcraw_emu: camera RAW (ARW, CR2/CR3, NEF, DNG, RAF, ORF...)
#   ffmpeg        -> ffmpeg + ffprobe: video validation, metadata stripping, and transcoding
RUN apk add --no-cache libheif-tools libraw-tools ffmpeg

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Keep application files root-owned so the runtime `node` user cannot modify source code
COPY . .

USER node
EXPOSE 3000

# Invoke node directly (no npm wrapper) for clean SIGTERM handling
CMD ["node", "server.js"]
