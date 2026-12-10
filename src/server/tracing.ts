// Tracing of ONE edit end to end (SPEC 8). Manual spans only, and only for edits that carry a W3C
// `traceparent`: the hot path of an untraced edit pays one `parent === ""` check and nothing else.
//
// The parent is passed explicitly (no AsyncLocalStorage, no auto-instrumentation): the context travels
// inside the protocol itself (EDIT frame -> Redis envelope -> UPDATE_T frame), which is the only place
// it can travel across two gateways and a browser anyway.
import { trace, ROOT_CONTEXT, SpanKind, TraceFlags, type Attributes, type Span } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, SimpleSpanProcessor, TracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace";

const TP = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** A started span plus the `traceparent` string that makes it the parent of whatever comes next. */
export interface TraceSpan {
  traceparent: string;
  end(attrs?: Attributes, endMs?: number): void;
}

export class Tracing {
  private provider?: TracerProvider;

  /**
   * `url` = OTLP/HTTP collector (Jaeger), `exporter` = an in-memory exporter for tests.
   * Neither given = tracing is off and `start` always returns null.
   */
  constructor(serviceName: string, instance: string, opts: { url?: string; exporter?: SpanExporter } = {}) {
    if (!opts.url && !opts.exporter) return;
    const processor = opts.exporter
      ? new SimpleSpanProcessor({ exporter: opts.exporter }) // tests want the span the moment it ends
      : new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${opts.url!.replace(/\/$/, "")}/v1/traces` }), scheduledDelayMillis: 500 });
    this.provider = new TracerProvider({
      resource: resourceFromAttributes({ "service.name": serviceName, "service.instance.id": instance }),
      spanProcessors: [processor],
    });
  }

  get enabled() { return this.provider !== undefined; }

  /** Start a child of `parent` (a traceparent string). Returns null when tracing is off or `parent` is empty/invalid. */
  start(name: string, parent: string, attrs: Attributes = {}, startMs?: number): TraceSpan | null {
    if (!this.provider || parent === "") return null;
    const m = TP.exec(parent);
    if (!m) return null;
    const ctx = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: m[1], spanId: m[2], traceFlags: parseInt(m[3], 16) & TraceFlags.SAMPLED, isRemote: true,
    });
    const span: Span = this.provider.getTracer("collab").startSpan(name, { kind: SpanKind.INTERNAL, attributes: attrs, startTime: startMs }, ctx);
    return wrap(span);
  }

  /** New root span (used by the trace tool for the client side). */
  root(name: string, attrs: Attributes = {}): TraceSpan | null {
    if (!this.provider) return null;
    return wrap(this.provider.getTracer("collab").startSpan(name, { attributes: attrs }, ROOT_CONTEXT));
  }

  async shutdown() { await this.provider?.shutdown(); }
  async flush() { await this.provider?.forceFlush(); }
}

function wrap(span: Span): TraceSpan {
  const c = span.spanContext();
  return {
    traceparent: `00-${c.traceId}-${c.spanId}-${(c.traceFlags & 0xff).toString(16).padStart(2, "0")}`,
    end: (attrs, endMs) => { if (attrs) span.setAttributes(attrs); span.end(endMs); },
  };
}

/** traceparent -> trace id, for log lines (`trace_id`). Empty when there is none. */
export const traceIdOf = (tp: string) => TP.exec(tp)?.[1] ?? "";
