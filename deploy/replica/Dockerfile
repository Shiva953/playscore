# Builds the score-node binary for a read replica (Linux arm64, for AWS Graviton). The binary is
# copied out and run under systemd on the instance (see deploy/replica/user-data.sh):
#   docker buildx build --platform linux/arm64 -f deploy/replica/Dockerfile --output type=local,dest=out .
FROM rust:1.92-bookworm AS build
WORKDIR /src
COPY engine engine
COPY anchor/programs anchor/programs
COPY anchor/Cargo.toml anchor/Cargo.toml
COPY backend backend
RUN rm -f anchor/rust-toolchain.toml && cargo build --release --manifest-path backend/Cargo.toml

FROM scratch
COPY --from=build /src/backend/target/release/score-node /score-node
