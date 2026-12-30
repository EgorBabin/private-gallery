# Shared image for backend and photo-worker (see docker-compose.yaml).
# Alpine (musl) keeps the image compact and avoids glibc memory fragmentation in sharp.
FROM node:24-alpine3.23

# Media format decoders/transcoders and PostgreSQL 18 backup client:
#   libheif-tools       -> heif-dec: iPhone HEIC/HEIF (HEVC via libde265)
#   libraw-tools        -> dcraw_emu: camera RAW (ARW, CR2/CR3, NEF, DNG, RAF, ORF...)
#   ffmpeg              -> ffmpeg + ffprobe: video validation, metadata stripping, and transcoding
#   postgresql18-client -> pg_dump 18: automated S3 DB backups aligned with postgres:18 server
RUN apk add --no-cache libheif-tools libraw-tools ffmpeg postgresql18-client \
    && pg_dump --version \
    && pg_dump --version | grep -Eq 'pg_dump \(PostgreSQL\) 18\.'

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
