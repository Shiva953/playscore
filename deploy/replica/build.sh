#!/bin/bash
# Build the linux score-node binary (x86_64 by default; ARCH=arm64 for Graviton) on a temporary EC2 machine (no local Docker or disk
# needed), upload it to S3, and let the machine terminate itself. Prints a presigned download URL
# (valid 7 days) for deploy/replica/launch.sh.
#   deploy/replica/build.sh            (from the repo root; builds the working tree)
set -euo pipefail
REGION=${BUILD_REGION:-ap-southeast-2}
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET=score-artifacts-$ACCOUNT
STAMP=$(date +%Y%m%d-%H%M%S)
HERE=$(cd "$(dirname "$0")" && pwd)
aws() { command aws --region "$REGION" --output text "$@"; }

aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1 || {
  aws s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null
  aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
}
TGZ=$(mktemp -t score-src).tgz
tar czf "$TGZ" --exclude target --exclude '.anchor' engine anchor/programs anchor/Cargo.toml backend
aws s3 cp --quiet "$TGZ" "s3://$BUCKET/src/$STAMP.tgz"
rm -f "$TGZ"
SRC=$(aws s3 presign "s3://$BUCKET/src/$STAMP.tgz" --expires-in 7200)
eval "$(command aws configure export-credentials --format env)"
PUT=$(python3 "$HERE/presign_put.py" "$REGION" "$BUCKET" "bin/score-node-$STAMP" 7200)
LOGPUT=$(python3 "$HERE/presign_put.py" "$REGION" "$BUCKET" "bin/build-$STAMP.log" 7200)

UD=$(mktemp)
cat >"$UD" <<EOF
#!/bin/bash
exec >/var/log/score-build.log 2>&1
set -x
trap 'curl -fsS -X PUT --upload-file /var/log/score-build.log "$LOGPUT"; shutdown -h now' EXIT
export HOME=/root DEBIAN_FRONTEND=noninteractive
apt-get update -q && apt-get install -y -q build-essential pkg-config curl
curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.92.0
. /root/.cargo/env
mkdir -p /root/src && curl -fsSL "$SRC" | tar xz -C /root/src
cd /root/src && rm -f anchor/rust-toolchain.toml
cargo build --release --manifest-path backend/Cargo.toml
curl -fsS -X PUT --upload-file backend/target/release/score-node "$PUT"
EOF
AMI=$(aws ec2 describe-images --owners 099720109477 --filters "Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-${ARCH:-amd64}-server-*" --query 'sort_by(Images,&CreationDate)[-1].ImageId')
ID=$(aws ec2 run-instances --image-id "$AMI" --instance-type "${BUILD_TYPE:-m7i-flex.large}" --user-data "file://$UD" \
  --instance-initiated-shutdown-behavior terminate --metadata-options HttpTokens=required \
  --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=30,VolumeType=gp3,DeleteOnTermination=true}' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=score-builder}]' --query 'Instances[0].InstanceId')
rm -f "$UD"
echo "builder $ID: building (about 25 minutes on 2 vCPUs)..." >&2
# (aws's own waiter gives up after 10 minutes; a 2-vCPU build takes longer)
for _ in $(seq 1 180); do
  [ "$(aws ec2 describe-instances --instance-ids "$ID" --query 'Reservations[0].Instances[0].State.Name')" = terminated ] && break
  sleep 20
done
if ! aws s3api head-object --bucket "$BUCKET" --key "bin/score-node-$STAMP" >/dev/null 2>&1; then
  echo "build failed; log:" >&2
  aws s3 cp "s3://$BUCKET/bin/build-$STAMP.log" - | tail -30 >&2
  exit 1
fi
aws s3 presign "s3://$BUCKET/bin/score-node-$STAMP" --expires-in 604800
