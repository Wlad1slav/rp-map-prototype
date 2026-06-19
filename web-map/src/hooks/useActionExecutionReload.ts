import { useEffect, useRef } from 'react';

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';

/**
 * Subscribes to the BE execution-stream SSE endpoint.
 * When a batch finishes after processing was observed, refreshes dynamic data without a full page reload.
 */
export function useActionExecutionReload(onExecutionComplete?: () => void | Promise<void>): void {
  const sawProcessingRef = useRef(false);
  const onExecutionCompleteRef = useRef(onExecutionComplete);

  useEffect(() => {
    onExecutionCompleteRef.current = onExecutionComplete;
  }, [onExecutionComplete]);

  useEffect(() => {
    const es = new EventSource(`${apiBaseUrl}/actions/execution-stream`);

    es.onmessage = (event: MessageEvent<string>) => {
      try {
        const data: { processing: boolean } = JSON.parse(event.data);
        if (data.processing) {
          sawProcessingRef.current = true;
        } else if (sawProcessingRef.current) {
          sawProcessingRef.current = false;
          void onExecutionCompleteRef.current?.();
        }
      } catch {
        /* ignore malformed messages */
      }
    };

    return () => es.close();
  }, []);
}
