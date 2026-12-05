# Self-hosted image. The process calls S3, so the host must be able to reach
# the bucket. A public bind requires GALIOT_PROXY_TOKEN or GALIOT_GATE at
# runtime (the server refuses to start without one). Do not bake the gate into
# the image.
# Pinned by digest, matching the SHA-pin policy used for actions and tools. The
# digest is a multi-platform index (linux/amd64 and linux/arm64).
#
# The build stage runs on the build machine's own architecture: its output
# (dist/ and server.js) is platform-independent JavaScript. The final stage only
# copies files, so a multi-arch build needs no emulation.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY index.html vite.config.ts tsconfig.json ./
COPY src/ ./src/
COPY public/ ./public/
COPY scripts/server.ts scripts/copy-pdfjs-assets.ts scripts/buildMarker.ts ./scripts/
RUN bun run build
RUN bun build scripts/server.ts --target=bun --outfile=server.js

# Final stage: the target platform's own base image (no --platform override).
FROM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895 AS base
WORKDIR /app

FROM base
COPY --from=build /app/dist ./dist
# The server resolves ../dist relative to its entry point.
COPY --from=build /app/server.js ./scripts/server.js
COPY LICENSE ./
ENV GALIOT_HOST=0.0.0.0
ENV NODE_ENV=production
ENV GALIOT_PORT=8788
EXPOSE 8788
# The base image ships an unprivileged `bun` user (uid 1000, matching the chart).
USER bun
# Liveness: the health endpoint answers without touching S3.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.GALIOT_PORT||'8788')+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "./scripts/server.js"]
