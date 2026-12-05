#!/usr/bin/env python3
"""Print a presigned S3 PUT URL (SigV4, query auth), so a machine without AWS credentials can upload
exactly one object. Credentials from AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (/ AWS_SESSION_TOKEN).
    presign_put.py <region> <bucket> <key> [seconds]"""
import datetime, hashlib, hmac, os, sys, urllib.parse

region, bucket, key = sys.argv[1:4]
expires = int(sys.argv[4]) if len(sys.argv) > 4 else 3600
ak, sk, tok = os.environ["AWS_ACCESS_KEY_ID"], os.environ["AWS_SECRET_ACCESS_KEY"], os.environ.get("AWS_SESSION_TOKEN")
now = datetime.datetime.now(datetime.timezone.utc)
amz, date = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
host = f"{bucket}.s3.{region}.amazonaws.com"
scope = f"{date}/{region}/s3/aws4_request"
q = {"X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": f"{ak}/{scope}", "X-Amz-Date": amz, "X-Amz-Expires": str(expires), "X-Amz-SignedHeaders": "host"}
if tok:
    q["X-Amz-Security-Token"] = tok
enc = lambda s: urllib.parse.quote(s, safe="-_.~")
qs = "&".join(f"{enc(k)}={enc(v)}" for k, v in sorted(q.items()))
path = "/" + "/".join(enc(p) for p in key.split("/"))
canonical = f"PUT\n{path}\n{qs}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD"
to_sign = f"AWS4-HMAC-SHA256\n{amz}\n{scope}\n{hashlib.sha256(canonical.encode()).hexdigest()}"
k = ("AWS4" + sk).encode()
for part in (date, region, "s3", "aws4_request"):
    k = hmac.new(k, part.encode(), hashlib.sha256).digest()
sig = hmac.new(k, to_sign.encode(), hashlib.sha256).hexdigest()
print(f"https://{host}{path}?{qs}&X-Amz-Signature={sig}")
