# syntax=docker/dockerfile:1.7

FROM golang:1.26-bookworm AS build
WORKDIR /src

COPY go.mod go.sum* ./
RUN --mount=type=cache,target=/go/pkg/mod \
    go mod download

COPY . .
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" \
      -o /out/flowfaked ./cmd/flowfaked

FROM debian:bookworm-slim

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates \
      ethtool \
      iproute2 \
      iputils-ping \
      jq \
      nftables \
      procps \
      python3 \
      tcpdump \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /out/flowfaked /usr/local/bin/flowfaked
COPY tests/docker/run-netns.sh /opt/flowfake-tests/run-netns.sh
COPY tests/helpers /opt/flowfake-tests/helpers

ENTRYPOINT ["/opt/flowfake-tests/run-netns.sh"]
