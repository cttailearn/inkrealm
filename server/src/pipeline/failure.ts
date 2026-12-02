/**
 * 编译失败分类
 *
 * 一次长书编译要跑几十次模型调用，任何一次都可能以某种方式失败。把它们都归成
 * 「编译失败」对用户没有帮助——输出被思维链吃穿、密钥过期、网关 502、模型没按
 * JSON 输出，这四件事的解决办法完全不同。这里把原始报错翻成人话 + 可执行建议。
 */

import type { FailureAdvice, FailureKind, Settings } from '../../../shared/types.ts'

/** 从报错文本里认出这是哪一类问题。顺序即优先级：越具体的越先判。 */
export function classifyFailure(raw: string, settings?: Settings): FailureAdvice {
  const text = raw ?? ''
  const lower = text.toLowerCase()
  const maxTokens = settings?.maxTokens ?? 0
  const reasoning = settings?.reasoning && settings.reasoning !== 'off'

  /* 1. 输出被截断：最典型也最该优先识别的一种。
        推理型模型的思维链和正文共用同一个输出预算，上限给低了正文一个字也留不下。 */
  if (/stop=length|\bmax_tokens\b|maximum context|context length exceeded|truncat|output limit/i.test(text)) {
    const raised = Math.min(65536, Math.max(16384, (maxTokens || 4096) * 4))
    return {
      kind: 'truncated',
      title: '输出预算被用光了，模型还没开始写正文就停了',
      detail: text,
      hints: [
        reasoning
          ? `当前思考强度是「${settings!.reasoning}」，思维链和正文吃同一份输出预算。把「单次输出上限」从 ${maxTokens || '?'} 调到 ${raised} 以上，或在设置里把思考强度降到「低」。`
          : `把设置里的「单次输出上限」调到 ${raised} 以上。`,
        '也可以把「每次编几章」调小（比如 4 章），一次让模型写的内容更少。',
        '重试会从失败的那一步接着往下跑，前面已经生成的步骤不会白跑。',
      ],
      raiseMaxTokensTo: raised,
    }
  }

  /* 2. 密钥 / 权限 */
  if (/\b401\b|\b403\b|unauthor|invalid api key|incorrect api key|authentication|permission denied|api key/i.test(lower)) {
    return {
      kind: 'auth',
      title: '端点拒绝了这次请求：密钥不对，或者这个模型没开通',
      detail: text,
      hints: [
        '打开右上角「设置 → 模型」，核对 API 密钥与接口地址。',
        '用「测试连接」按钮单独验证一次——它只发一句话，几秒就知道通不通。',
        '有些网关按分组授权，密钥有效但模型没开通时也会回 401/403。',
      ],
    }
  }

  /* 3. 限流 / 余额 */
  if (/\b429\b|rate limit|too many requests|quota|insufficient|balance|exceeded your current/i.test(lower)) {
    return {
      kind: 'rate',
      title: '被限流了，或者账户额度不够了',
      detail: text,
      hints: [
        '等一两分钟再点重试——已经编好的步骤会复用，不用从头再来。',
        '把设置里的「并发卷数」降到 1，让请求一个一个发。',
        '如果提示余额不足，需要去服务商那边充值。',
      ],
    }
  }

  /* 4. 网关 / 网络 */
  if (/\b50\d\b|bad gateway|service unavailable|internal server error|overloaded|fetch failed|econnreset|econnrefused|socket hang up|network|dns|enotfound/i.test(lower)) {
    return {
      kind: 'network',
      title: '连不上端点，或者端点自己出错了',
      detail: text,
      hints: [
        '点「重试」即可——网络抖动和网关 5xx 基本都是瞬时的，前面完成的步骤不会重跑。',
        '如果一直失败，用「测试连接」确认端点是否还在线。',
        '自建网关遇到长请求容易被反代超时切断，可以调小「每次编几章」。',
      ],
    }
  }

  /* 5. 超时 */
  if (/超时|timeout|timed out|etimedout/i.test(text)) {
    return {
      kind: 'timeout',
      title: '模型太久没有响应，这次调用被中断了',
      detail: text,
      hints: [
        '在设置里把「单次超时」调大（比如从 240 秒到 600 秒）。',
        '推理强度高、章节又长时，一次调用几分钟很正常。',
        '把「每次编几章」调小，单次要写的内容少了，自然更快。',
      ],
    }
  }

  /* 6. JSON 不合规 */
  if (/输出不合规|无法解析为 JSON|结构与约定不符|JSON/i.test(text)) {
    return {
      kind: 'json',
      title: '模型没有按约定的 JSON 结构输出',
      detail: text,
      hints: [
        '重试通常有效——同一段提示词再问一次，模型经常就规整了。',
        '如果反复失败，说明这个模型对严格 JSON 的服从度不够，换一个更强的模型试试。',
        '把「单次输出上限」调大也有帮助：输出被截断时 JSON 一定是残缺的。',
      ],
      raiseMaxTokensTo: Math.min(65536, Math.max(16384, (maxTokens || 4096) * 4)),
    }
  }

  /* 7. 配置问题 */
  if (/需要填写|不在 .* 的目录中|尚未支持|没有填写|配置/i.test(text)) {
    return {
      kind: 'config',
      title: '当前的模型配置不完整',
      detail: text,
      hints: [
        '打开「设置 → 模型」补齐接口地址与模型名。',
        '自定义端点必须填 Base URL（形如 https://example.com/v1）。',
        '不确定的话点「拉取模型」，让服务端直接问端点有哪些模型可用。',
      ],
    }
  }

  /* 8. 主动取消 */
  if (/已取消|abort/i.test(text)) {
    return {
      kind: 'aborted',
      title: '这次编译被取消了',
      detail: text,
      hints: ['点「重试」可以接着编——已经完成的步骤不会重跑。'],
    }
  }

  return {
    kind: 'unknown',
    title: '编译中断了',
    detail: text,
    hints: [
      '先点「重试」：已完成的步骤会被复用，不会从头再花一遍 token。',
      '如果同一个步骤反复失败，用「测试连接」确认模型可用，再考虑换模型或调小批次。',
    ],
  }
}

/** 这个失败是否值得自动重试一次（网络类抖动）。 */
export function isTransientKind(kind: FailureKind): boolean {
  return kind === 'network' || kind === 'rate'
}
