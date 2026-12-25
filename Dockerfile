FROM oven/bun:1.5.0 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src src
RUN bun run build && bun build src/extensions/gif.ts --target=bun --outfile=/out/gif.js && \
    arch="$(bun -p 'process.arch')" && \
    install -Dm755 "node_modules/@earendil-works/pi-env/bin/pi-env-linux-$arch/pi-env" /out/pi-env

FROM python:3.14-slim-trixie AS launcher
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev tini
COPY init.c /
RUN gcc -O2 -Wall -Werror -o /pi-init /init.c -lseccomp

FROM python:3.14-slim-trixie AS base
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates fontconfig fonts-dejavu-core libseccomp2 libstdc++6 \
    && rm -rf /var/lib/apt/lists/*

FROM base AS media
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && mkdir -p /media/lib \
    && ldd /usr/bin/ffmpeg /usr/bin/ffprobe | awk '$2 == "=>" && $3 ~ /^\// {print $3}' | sort -u > /media/libs

FROM base AS packed
COPY --from=media /usr/bin/ffmpeg /usr/bin/ffprobe /usr/bin/
RUN --mount=from=media,target=/source \
    set -eu; while read -r file; do \
      if [ ! -e "$file" ]; then mkdir -p "${file%/*}"; chroot /source cat "$file" > "$file"; fi; \
    done < /source/media/libs; \
    cp -an /source/usr/share/doc/. /usr/share/doc/; ldconfig
ADD --chmod=644 --checksum=sha256:8a07213b51a7c5a61d7ce192728f21483cdbbcb9c74cedf461c57ab35a762d45 \
    https://github.com/lxgw/LxgwWenkaiGB-Lite/releases/download/v1.530/LXGWWenKaiGBLite-Regular.ttf /usr/local/share/fonts/
ADD --chmod=644 --checksum=sha256:15671215ab769fdc7162a045d56fd7d7e477c51b04e6b3c761d914d8fdd6cc44 \
    https://raw.githubusercontent.com/googlefonts/noto-emoji/v2026-09-24-unicode18_0/2D/fonts/NotoColorEmoji.ttf /usr/local/share/fonts/
ADD --chmod=644 --checksum=sha256:96b4e277f74412568e53ec799a1f3d1c839a23def5bba640af9243045756653e \
    https://raw.githubusercontent.com/lxgw/LxgwWenkaiGB-Lite/v1.530/OFL.txt /usr/local/share/doc/lxgw/OFL.txt
ADD --chmod=644 --checksum=sha256:500bb1ccf43df7bbb522112f9133a52b16e1c35e809632f5d8609b179152de5b \
    https://raw.githubusercontent.com/googlefonts/noto-emoji/v2026-09-24-unicode18_0/LICENSE /usr/local/share/doc/noto-emoji/OFL.txt
RUN fc-cache -f && pip install --no-cache-dir --no-compile --only-binary=:all: 'Pillow>=12,<13'
RUN set -eu; mkdir -p /jails/0 /jails/1/etc; \
    cp -al /usr /jails/1/; \
    cp -a /etc/alternatives /etc/fonts /etc/ld.so.cache /jails/1/etc/; \
    for name in bin lib lib64; do ln -s "usr/$name" "/jails/1/$name"; done; \
    for slot in $(seq 2 8); do cp -al /jails/1 "/jails/$slot"; done
FROM scratch AS runtime
COPY --from=packed / /
LABEL org.opencontainers.image.source="https://github.com/awsl-project/awsl-pi-bot" \
      org.opencontainers.image.description="Pi Durable with integrated workspace sandboxes and MCP plugins"
ENV LANG=C.UTF-8 PATH=/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin
RUN test /usr/bin/bash -ef /jails/8/usr/bin/bash \
    && test ! -e /jails/0/usr && chroot /jails/1 python -B -c 'from PIL import ImageFont' \
    && chroot /jails/8 ffmpeg -version >/dev/null
RUN fc-match ":lang=zh-cn" | grep LXGW
RUN install -d -m 0750 -o 1000 -g 1001 /data && install -d -m 0750 -g 1001 /run/pi
COPY --from=build /usr/local/bin/bun /usr/local/bin/
COPY --from=build /out/gif.js /opt/
COPY --from=build /app/dist/awsl-pi-bot /usr/local/bin/
COPY --from=build /out/pi-env /opt/runner/pi-env
COPY --from=launcher /usr/bin/tini /usr/bin/tini
COPY --from=launcher /pi-init /usr/local/bin/
COPY defaults /opt/defaults
USER 0:1001
ENTRYPOINT ["/usr/local/bin/pi-init"]
