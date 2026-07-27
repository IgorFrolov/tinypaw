const supportedEventTypes = new Set([
  'response.created',
  'response.output_text.delta',
  'response.completed',
]);

const responseId = (event) => event.response?.id || null;

export const normalizeResponseStreamEvent = ({ step, event, sequence }) => {
  if (!supportedEventTypes.has(event.type)) {
    return null;
  }

  if (event.type === 'response.output_text.delta') {
    return {
      sequence,
      type: event.type,
      step,
      delta: event.delta || '',
      itemId: event.item_id || null,
      outputIndex: event.output_index ?? null,
      contentIndex: event.content_index ?? null,
    };
  }

  return {
    sequence,
    type: event.type,
    step,
    responseId: responseId(event),
    status: event.response?.status || null,
  };
};

export const createJobStreamReporter = (job, flushIntervalMs = 25) => {
  const events =
    job.progress?.type === 'openai.responses'
    && Array.isArray(job.progress.events)
      ? [...job.progress.events]
      : [];
  let sequence = events.reduce(
    (maximum, event) =>
      Number.isInteger(event.sequence)
        ? Math.max(maximum, event.sequence)
        : maximum,
    0,
  );
  let pendingDelta = null;
  let lastDeltaFlushAt = 0;

  const persist = async (normalized) => {
    sequence += 1;
    events.push({ ...normalized, sequence });
    await job.updateProgress({
      type: 'openai.responses',
      events: [...events],
    });
  };

  const flushDelta = async () => {
    if (!pendingDelta) {
      return;
    }
    const delta = pendingDelta;
    pendingDelta = null;
    lastDeltaFlushAt = Date.now();
    await persist(delta);
  };

  return async ({ step, event }) => {
    const normalized = normalizeResponseStreamEvent({
      step,
      event,
      sequence: 0,
    });
    if (!normalized) {
      return;
    }

    if (event.type === 'response.output_text.delta') {
      if (
        pendingDelta
        && pendingDelta.step === normalized.step
        && pendingDelta.itemId === normalized.itemId
        && pendingDelta.outputIndex === normalized.outputIndex
        && pendingDelta.contentIndex === normalized.contentIndex
      ) {
        pendingDelta.delta += normalized.delta;
      } else {
        await flushDelta();
        pendingDelta = normalized;
      }

      if (Date.now() - lastDeltaFlushAt >= flushIntervalMs) {
        await flushDelta();
      }
      return;
    }

    await flushDelta();
    await persist(normalized);
  };
};

export const unreadJobStreamEvents = (progress, lastSequence = 0) => {
  if (
    progress?.type !== 'openai.responses'
    || !Array.isArray(progress.events)
  ) {
    return [];
  }
  return progress.events.filter(
    (event) =>
      Number.isInteger(event.sequence)
      && event.sequence > lastSequence
      && supportedEventTypes.has(event.type),
  );
};
