"""Compute privacy-preserving WeChat HMAC identifiers from environment variables."""

from __future__ import annotations

import json
import os
import sys
from collections.abc import Mapping

from .wechat_ingress import IdentityHasher


def compute_wechat_ids(environment: Mapping[str, str] | None = None) -> dict[str, str]:
    values = os.environ if environment is None else environment
    raw_key = (values.get("AGENT_IDENTITY_KEY") or "").strip()
    if not raw_key:
        raise ValueError("AGENT_IDENTITY_KEY is required")
    try:
        key = bytes.fromhex(raw_key)
    except ValueError:
        raise ValueError("AGENT_IDENTITY_KEY must be a hex string") from None

    conversation = (
        values.get("WECHAT_EXPECTED_CONVERSATION")
        or values.get("AGENT_WECHAT_VISUAL_CONVERSATION")
        or ""
    ).strip()
    if not conversation:
        raise ValueError(
            "WECHAT_EXPECTED_CONVERSATION or AGENT_WECHAT_VISUAL_CONVERSATION is required"
        )

    hasher = IdentityHasher(key)
    return {
        "trustedSenderId": hasher.identifier("sender", conversation),
        "conversationId": hasher.identifier("conversation", conversation),
    }


def main() -> int:
    try:
        ids = compute_wechat_ids()
    except ValueError as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=True), file=sys.stderr)
        return 2
    print(json.dumps(ids, ensure_ascii=True))
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
