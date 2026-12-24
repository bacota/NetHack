#!/bin/sh
# Download DynamoDB Local, Amazon's version of DynamoDB for tests, to the
# cache directory.  It needs Java 21, but no Docker and no AWS account.
set -eu
dir=$(cd "$(dirname "$0")" && pwd)/.cache/dynamodb-local
url=https://d1ni2b6xgvw0s0.cloudfront.net/v2.x/dynamodb_local_latest.tar.gz
[ -f "$dir/DynamoDBLocal.jar" ] && exit 0
rm -rf "$dir.new"
mkdir -p "$dir.new"
cd "$dir.new"
curl -fsS -o dynamodb_local_latest.tar.gz "$url"
curl -fsS "$url.sha256" | sha256sum -c - >/dev/null
tar -xzf dynamodb_local_latest.tar.gz
rm dynamodb_local_latest.tar.gz
rm -rf "$dir"
mv "$dir.new" "$dir"
