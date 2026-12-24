"""Offline review only. Read a public-bucket policy export on stdin. No MinIO client."""
import hashlib
import json
import sys


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate field")
        result[key] = value
    return result


def plan(raw):
    original = json.loads(raw, object_pairs_hook=unique)
    if original.get("Version") != "2012-10-17" or set(original) - {"Version", "Statement", "Id"}:
        raise ValueError("unexpected policy format")
    rules = original["Statement"]
    if isinstance(rules, dict):
        rules = [rules]
    if not isinstance(rules, list) or not rules:
        raise ValueError("missing statements")
    grants = []
    for i, rule in enumerate(rules):
        if rule.get("Effect") == "Deny":
            continue
        if (rule.get("Effect") != "Allow" or set(rule) - {"Sid", "Effect", "Principal", "Action", "Resource"}
                or rule.get("Principal") not in ("*", {"AWS": "*"}, {"AWS": ["*"]})
                or rule.get("Action") not in ("s3:GetObject", ["s3:GetObject"])
                or rule.get("Resource") not in ("arn:aws:s3:::circles/*", ["arn:aws:s3:::circles/*"])):
            raise ValueError("unreviewed grant")
        grants.append(i)
    if not grants:
        return "KEEP_UNCHANGED"
    if len(grants) != 1:
        raise ValueError("ambiguous grants")
    if len(rules) == 1:
        return "STOP_SEPARATE_POLICY_DELETION_APPROVAL_REQUIRED"
    return "REVIEW_REMOVAL_OF_STATEMENT_" + str(grants[0]) + "_PRESERVE_ALL_DENIES"


if __name__ == "__main__":
    data = sys.stdin.buffer.read()
    try:
        print(hashlib.sha256(data).hexdigest(), plan(data))
    except (ValueError, KeyError, TypeError, AttributeError):
        sys.exit("STOP: unknown policy shape or permissions. Preserve the original for review.")
