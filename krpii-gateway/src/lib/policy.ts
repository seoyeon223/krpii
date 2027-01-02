/**
 * 팀 정책: 개인정보 유형별 허용·마스킹·차단.
 *
 *   block : 하나라도 있으면 요청 전체를 막는다
 *   mask  : 그 값을 가린다. 정책에 없는 유형의 기본값
 *   allow : 그 값만 그대로 보낸다. 같은 요청의 다른 유형에는 영향이 없다
 *
 * 같은 자리를 두 유형이 함께 가리키거나, 허용한 값이 가릴 값과 같으면 강한 쪽(block > mask > allow)을 따른다.
 */

import type { PiiMatch, Policy, PolicyAction } from '../types';

const STRENGTH: Record<PolicyAction, number> = { allow: 0, mask: 1, block: 2 };

export function actionFor(policy: Policy | undefined, type: string): PolicyAction {
  return policy && Object.hasOwn(policy, type) ? policy[type] : 'mask';
}

export function strengthOf(policy: Policy | undefined, type: string): number {
  return STRENGTH[actionFor(policy, type)];
}

/** 이 요청을 막아야 하는 유형들. 정책이 없는 키(Cloudflare 배포)는 block_on_pii를 따른다 */
export function blockedTypes(
  vk: { policy?: Policy; block_on_pii: boolean },
  matches: PiiMatch[],
): { types: string[]; reason: string } | null {
  const hit = vk.policy
    ? matches.filter((m) => actionFor(vk.policy, m.entity_type) === 'block')
    : vk.block_on_pii
      ? matches
      : [];
  if (hit.length === 0) return null;
  return {
    types: [...new Set(hit.map((m) => m.entity_type))],
    reason: vk.policy ? 'policy_block' : 'pii_detected_and_block_enabled',
  };
}
