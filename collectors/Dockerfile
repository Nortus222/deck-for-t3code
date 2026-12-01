FROM node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS build

ARG TARGETARCH
WORKDIR /build
COPY --chmod=0644 LICENSE collectors/config.example.json collectors/sea-config.json collectors/windows-machine.cjs ./

RUN node --build-sea sea-config.json \
    && chmod 0755 deck-machine-collector \
    && install -m 0644 /usr/local/LICENSE LICENSE.node \
    && tar --format=ustar --mtime=@0 --owner=0 --group=0 --numeric-owner \
        -cf collector.tar LICENSE LICENSE.node config.example.json deck-machine-collector \
    && mkdir /out \
    && gzip -n -9 < collector.tar > "/out/deck-machine-collector-linux-${TARGETARCH}.tar.gz"

FROM scratch
COPY --from=build /out/ /
