# multi-stage: build frontend -> non-root caddy

# Stage 1: build frontend static bundle
FROM node:24-alpine3.22 AS builder
WORKDIR /app

COPY frontend/package*.json ./frontend/
RUN cd frontend && npm ci

# Only public VITE_* values are baked into the frontend bundle;
# .env secrets are never copied into the build context or image layers.
ARG VITE_NAME=
ARG VITE_APP_NAME=
ARG VITE_APP_SHORT_NAME=
ARG VITE_DEFAULT_LANGUAGE=ru
ARG VITE_DOMAIN=
ARG VITE_PROTOCOL=https://
ARG VITE_MAX_UPLOAD_IMAGES=15
ARG VITE_S3_PUBLIC_ORIGIN=
ENV VITE_NAME=${VITE_APP_NAME:-$VITE_NAME} \
    VITE_APP_NAME=${VITE_APP_NAME:-$VITE_NAME} \
    VITE_APP_SHORT_NAME=$VITE_APP_SHORT_NAME \
    VITE_DEFAULT_LANGUAGE=$VITE_DEFAULT_LANGUAGE \
    VITE_DOMAIN=$VITE_DOMAIN \
    VITE_PROTOCOL=$VITE_PROTOCOL \
    VITE_MAX_UPLOAD_IMAGES=$VITE_MAX_UPLOAD_IMAGES \
    VITE_S3_PUBLIC_ORIGIN=$VITE_S3_PUBLIC_ORIGIN

COPY frontend ./frontend
RUN cd frontend && npm run build


# Stage 2: Caddy HTTPS + static files + /api reverse proxy (non-root)
FROM caddy:2.10-alpine

RUN addgroup -g 1000 -S caddy && \
    adduser -u 1000 -S -G caddy -H -s /sbin/nologin caddy && \
    mkdir -p /data/caddy /config/caddy && \
    chown -R caddy:caddy /data /config

COPY caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=builder /app/frontend/dist /srv

USER caddy
