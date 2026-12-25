import type { Provider } from "../providers/provider";

/** Set by createFailover: the provider instance (address, key, metering) that must carry this one call. */
export const ROUTE_PROVIDER: unique symbol = Symbol("jsx-ai.route-provider");

export interface RouteCarrier {
  [ROUTE_PROVIDER]?: Provider;
}
