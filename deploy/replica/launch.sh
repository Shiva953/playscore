#!/bin/bash
# Launch a score read replica in an AWS region (EC2 t3.small, Ubuntu 24.04 amd64, Caddy HTTPS on
# <elastic-ip>.sslip.io). Idempotent for the key pair, security group and Elastic IP; refuses to
# start a second instance in the same region.
#   deploy/replica/launch.sh <region> <binary-url> [primary-url]
# Prints the replica's https URL. SSH: ssh -i ~/.ssh/score_replica ubuntu@<host>
set -euo pipefail
REGION=$1
BIN_URL=$2
PRIMARY=${3:-https://score-node-production.up.railway.app}
NAME=score-replica
TYPE=${REPLICA_TYPE:-t3.small}
KEY=$HOME/.ssh/score_replica
HERE=$(cd "$(dirname "$0")" && pwd)
aws() { command aws --region "$REGION" --output text "$@"; }

[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N "" -C "$NAME" -f "$KEY"
aws ec2 describe-key-pairs --key-names "$NAME" >/dev/null 2>&1 || aws ec2 import-key-pair --key-name "$NAME" --public-key-material "fileb://$KEY.pub" >/dev/null

if [ -n "$(aws ec2 describe-instances --filters "Name=tag:Name,Values=$NAME" "Name=instance-state-name,Values=pending,running,stopping,stopped" --query 'Reservations[].Instances[].InstanceId')" ]; then
  echo "a $NAME instance already exists in $REGION" >&2
  exit 1
fi

VPC=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId')
SG=$(aws ec2 describe-security-groups --filters "Name=group-name,Values=$NAME" "Name=vpc-id,Values=$VPC" --query 'SecurityGroups[0].GroupId')
if [ "$SG" = "None" ] || [ -z "$SG" ]; then
  SG=$(aws ec2 create-security-group --group-name "$NAME" --description "score read replica: https + ssh from the operator" --vpc-id "$VPC" --query GroupId)
  for p in 80 443; do
    aws ec2 authorize-security-group-ingress --group-id "$SG" --ip-permissions "IpProtocol=tcp,FromPort=$p,ToPort=$p,IpRanges=[{CidrIp=0.0.0.0/0}],Ipv6Ranges=[{CidrIpv6=::/0}]" >/dev/null
  done
fi
MYIP=$(curl -fsS https://checkip.amazonaws.com)
aws ec2 authorize-security-group-ingress --group-id "$SG" --protocol tcp --port 22 --cidr "$MYIP/32" >/dev/null 2>&1 || true

ALLOC=$(aws ec2 describe-addresses --filters "Name=tag:Name,Values=$NAME" --query 'Addresses[0].AllocationId')
if [ "$ALLOC" = "None" ] || [ -z "$ALLOC" ]; then
  ALLOC=$(aws ec2 allocate-address --domain vpc --tag-specifications "ResourceType=elastic-ip,Tags=[{Key=Name,Value=$NAME}]" --query AllocationId)
fi
IP=$(aws ec2 describe-addresses --allocation-ids "$ALLOC" --query 'Addresses[0].PublicIp')
HOST="${IP//./-}.sslip.io"

AMI=$(aws ec2 describe-images --owners 099720109477 --filters "Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-${ARCH:-amd64}-server-*" --query 'sort_by(Images,&CreationDate)[-1].ImageId')
UD=$(mktemp)
sed -e "s#__BIN_URL__#${BIN_URL//&/\\&}#" -e "s#__PRIMARY__#$PRIMARY#" -e "s#__HOST__#$HOST#" "$HERE/user-data.sh" >"$UD"
ID=$(aws ec2 run-instances --image-id "$AMI" --instance-type "$TYPE" --key-name "$NAME" --security-group-ids "$SG" \
  --user-data "file://$UD" --metadata-options HttpTokens=required \
  --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=20,VolumeType=gp3,DeleteOnTermination=true}' \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$NAME}]" --query 'Instances[0].InstanceId')
rm -f "$UD"
aws ec2 wait instance-running --instance-ids "$ID"
aws ec2 associate-address --instance-id "$ID" --allocation-id "$ALLOC" >/dev/null
echo "https://$HOST"
