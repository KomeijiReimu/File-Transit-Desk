# Build from repo root after staging the verified Web artifact in backend/web/dist.
# Build each architecture on its native runner (CGO + SQLite, no emulation).
FROM golang:1.26.10-bookworm@sha256:5de7c99eb78ca5e515a4c340235d0955ec5964a5071c492c15503d7c267da473 AS build
WORKDIR /src
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/cmd/server ./cmd/server
COPY backend/internal ./internal
COPY backend/web ./web
RUN test -s web/dist/index.html && test -s web/dist/appearance.js && \
    CGO_ENABLED=1 go build -mod=readonly -trimpath -buildvcs=false \
    -tags embedweb -o /filetrans ./cmd/server
COPY backend/config.example.yaml backend/settings.example.yaml ./templates/
RUN test "$(grep -E '^[[:space:]]*(password_hash|password_sha256|totp_secret):' < templates/config.example.yaml)" = '  password_hash: "REPLACE_WITH_ADMIN_PASSWORD_HASH"' && \
    test "$(grep -E '^[[:space:]]*(password_hash|password_sha256|totp_secret):' < templates/settings.example.yaml)" = '  totp_secret: ""' && \
    sed -i 's|^  static_dir: .*|  static_dir: ""|' templates/settings.example.yaml && \
    grep -qx '  static_dir: ""' templates/settings.example.yaml

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /usr/share/zoneinfo /usr/share/zoneinfo
COPY --from=build /filetrans /usr/local/bin/filetrans
COPY --from=build /src/templates/ /usr/local/bin/
COPY LICENSE /usr/share/doc/filetrans/LICENSE
WORKDIR /data
RUN chown 10001:10001 /data
USER 10001:10001
EXPOSE 17878
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/filetrans"]
CMD ["-config", "/data/config.yaml"]
