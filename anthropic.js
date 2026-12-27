'use strict';

/**
 * Anthropic Messages API (/v1/messages) <-> OpenAI Chat Completions API (/v1/chat/completions)
 * Zero-dependency translator supporting streaming SSE, thinking/reasoning_content,
 * tool_use/tool_result, and multimodal image blocks.
 */

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function anthropicToOpenAIRequest(body, resolvedModel) {
  const messages = [];

  // System prompt
  if (typeof body.system === 'string' && body.system.length > 0) {
    messages.push({ role: 'system', content: body.system });
  } else if (Array.isArray(body.system)) {
    const sysText = extractText(body.system);
    if (sysText) messages.push({ role: 'system', content: sysText });
  }

  for (const msg of body.messages || []) {
    if (typeof msg.content === 'string') {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }

    if (!Array.isArray(msg.content)) continue;

    if (msg.role === 'user') {
      const toolResults = [];
      const userParts = [];

      for (const block of msg.content) {
        if (!block) continue;
        if (block.type === 'tool_result') {
          let resultContent = '';
          if (typeof block.content === 'string') {
            resultContent = block.content;
          } else if (Array.isArray(block.content)) {
            resultContent = extractText(block.content) || JSON.stringify(block.content);
          } else if (block.content != null) {
            resultContent = JSON.stringify(block.content);
          }
          toolResults.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: resultContent,
          });
        } else if (block.type === 'text') {
          userParts.push({ type: 'text', text: block.text || '' });
        } else if (block.type === 'image' && block.source) {
          if (block.source.type === 'base64') {
            const mime = block.source.media_type || 'image/png';
            userParts.push({
              type: 'image_url',
              image_url: { url: `data:${mime};base64,${block.source.data}` },
            });
          } else if (block.source.type === 'url' && block.source.url) {
            userParts.push({
              type: 'image_url',
              image_url: { url: block.source.url },
            });
          }
        }
      }

      for (const tr of toolResults) messages.push(tr);
      if (userParts.length === 1 && userParts[0].type === 'text') {
        messages.push({ role: 'user', content: userParts[0].text });
      } else if (userParts.length > 0) {
        messages.push({ role: 'user', content: userParts });
      }
    } else if (msg.role === 'assistant') {
      const textParts = [];
      const toolCalls = [];
      let reasoning = '';

      for (const block of msg.content) {
        if (!block) continue;
        if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        } else if (block.type === 'thinking' && block.thinking) {
          reasoning += block.thinking;
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id || `call_${Math.random().toString(36).slice(2, 10)}`,
            type: 'function',
            function: {
              name: block.name,
              arguments:
                typeof block.input === 'string'
                  ? block.input
                  : JSON.stringify(block.input ?? {}),
            },
          });
        }
      }

      const assistantMsg = {
        role: 'assistant',
        content: textParts.join('') || (toolCalls.length > 0 ? null : ''),
      };
      if (reasoning) assistantMsg.reasoning_content = reasoning;
      if (toolCalls.length > 0) assistantMsg.tool_calls = toolCalls;
      messages.push(assistantMsg);
    }
  }

  const openaiReq = {
    model: resolvedModel,
    messages,
    stream: Boolean(body.stream),
  };

  if (body.max_tokens != null) openaiReq.max_tokens = body.max_tokens;
  if (body.temperature != null) openaiReq.temperature = body.temperature;
  if (body.top_p != null) openaiReq.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    openaiReq.stop = body.stop_sequences;
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    openaiReq.tools = body.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
  }

  if (body.tool_choice) {
    if (body.tool_choice.type === 'auto') openaiReq.tool_choice = 'auto';
    else if (body.tool_choice.type === 'any') openaiReq.tool_choice = 'required';
    else if (body.tool_choice.type === 'none') openaiReq.tool_choice = 'none';
    else if (body.tool_choice.type === 'tool' && body.tool_choice.name) {
      openaiReq.tool_choice = { type: 'function', function: { name: body.tool_choice.name } };
    }
  }

  if (openaiReq.stream) {
    openaiReq.stream_options = { include_usage: true };
  }

  return openaiReq;
}

function mapFinishReason(reason) {
  switch (reason) {
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    default:
      return 'end_turn';
  }
}

function openAIToAnthropicResponse(data, requestedModel) {
  const choice = data?.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];

  if (msg.reasoning_content) {
    content.push({ type: 'thinking', thinking: msg.reasoning_content });
  }
  if (msg.content) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let input = {};
      try {
        input = JSON.parse(tc.function?.arguments || '{}');
      } catch {
        input = { _raw: tc.function?.arguments || '' };
      }
      content.push({
        type: 'tool_use',
        id: tc.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
        name: tc.function?.name || 'unknown',
        input,
      });
    }
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: '' });
  }

  const usage = data?.usage || {};
  return {
    id: data?.id ? `msg_${data.id}` : `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel || data?.model || 'neumate',
    content,
    stop_reason: mapFinishReason(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens || 0,
      output_tokens: usage.completion_tokens || 0,
    },
  };
}

function writeSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Pipes an OpenAI SSE fetch Response body into an Anthropic Messages SSE response.
 */
async function pipeOpenAIStreamToAnthropic(upstreamRes, res, requestedModel) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  res.flushHeaders?.();

  const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let started = false;
  let nextBlockIndex = 0;
  let thinkingBlockIndex = null;
  let textBlockIndex = null;
  const toolBlocks = new Map(); // openai tool index -> { blockIndex, id, name }
  let stopReason = 'end_turn';
  let inputTokens = 0;
  let outputTokens = 0;

  function ensureStarted() {
    if (started) return;
    started = true;
    writeSse(res, 'message_start', {
      type: 'message_start',
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: requestedModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  function closeThinkingIfOpen() {
    if (thinkingBlockIndex !== null) {
      writeSse(res, 'content_block_stop', {
        type: 'content_block_stop',
        index: thinkingBlockIndex,
      });
      thinkingBlockIndex = null;
    }
  }

  function closeTextIfOpen() {
    if (textBlockIndex !== null) {
      writeSse(res, 'content_block_stop', {
        type: 'content_block_stop',
        index: textBlockIndex,
      });
      textBlockIndex = null;
    }
  }

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;

        let chunk;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }

        if (chunk.usage) {
          if (chunk.usage.prompt_tokens != null) inputTokens = chunk.usage.prompt_tokens;
          if (chunk.usage.completion_tokens != null) outputTokens = chunk.usage.completion_tokens;
        }

        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta || {};

        ensureStarted();

        if (delta.reasoning_content) {
          if (thinkingBlockIndex === null) {
            thinkingBlockIndex = nextBlockIndex++;
            writeSse(res, 'content_block_start', {
              type: 'content_block_start',
              index: thinkingBlockIndex,
              content_block: { type: 'thinking', thinking: '' },
            });
          }
          writeSse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: thinkingBlockIndex,
            delta: { type: 'thinking_delta', thinking: delta.reasoning_content },
          });
        }

        if (delta.content) {
          closeThinkingIfOpen();
          if (textBlockIndex === null) {
            textBlockIndex = nextBlockIndex++;
            writeSse(res, 'content_block_start', {
              type: 'content_block_start',
              index: textBlockIndex,
              content_block: { type: 'text', text: '' },
            });
          }
          writeSse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: textBlockIndex,
            delta: { type: 'text_delta', text: delta.content },
          });
        }

        if (Array.isArray(delta.tool_calls)) {
          closeThinkingIfOpen();
          closeTextIfOpen();
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            let state = toolBlocks.get(idx);
            if (!state) {
              const blockIndex = nextBlockIndex++;
              state = {
                blockIndex,
                id: tc.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
                name: tc.function?.name || 'tool',
              };
              toolBlocks.set(idx, state);
              writeSse(res, 'content_block_start', {
                type: 'content_block_start',
                index: blockIndex,
                content_block: {
                  type: 'tool_use',
                  id: state.id,
                  name: state.name,
                  input: {},
                },
              });
            }
            if (tc.function?.arguments) {
              writeSse(res, 'content_block_delta', {
                type: 'content_block_delta',
                index: state.blockIndex,
                delta: {
                  type: 'input_json_delta',
                  partial_json: tc.function.arguments,
                },
              });
            }
          }
        }

        if (choice.finish_reason) {
          stopReason = mapFinishReason(choice.finish_reason);
        }
      }
    }

    ensureStarted();
    closeThinkingIfOpen();
    closeTextIfOpen();
    for (const state of toolBlocks.values()) {
      writeSse(res, 'content_block_stop', {
        type: 'content_block_stop',
        index: state.blockIndex,
      });
    }

    writeSse(res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: outputTokens, input_tokens: inputTokens },
    });
    writeSse(res, 'message_stop', { type: 'message_stop' });
  } finally {
    res.end();
  }
}

module.exports = {
  anthropicToOpenAIRequest,
  openAIToAnthropicResponse,
  pipeOpenAIStreamToAnthropic,
};
