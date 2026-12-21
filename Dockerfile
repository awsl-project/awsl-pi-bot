FROM oven/bun:1.5.0 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src src
RUN bun run build && \
    arch="$(bun -p 'process.arch')" && \
    install -Dm755 "node_modules/@earendil-works/pi-env/bin/pi-env-linux-$arch/pi-env" /runner/pi-env

FROM debian:bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/awsl-project/awsl-pi-bot"
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /app/dist/awsl-pi-bot /usr/local/bin/
COPY --from=build /runner /opt/runner
COPY defaults /opt/defaults
ENV PATH="/opt/runner:${PATH}"
RUN install -d -o 1000 -g 1001 /data
USER 1000:1001
ENTRYPOINT ["/usr/local/bin/awsl-pi-bot"]
