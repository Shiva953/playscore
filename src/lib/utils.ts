import { cn } from "cn";

export { cn };

type StateClass<S> = string | ((state: S) => string | undefined) | undefined;

/** Our base classes merged with a ui-sdk part's `className`, which may be a function of the part's state. */
export function withClass<S>(base: string, className: StateClass<S>): StateClass<S> {
  return typeof className === "function" ? (state: S) => cn(base, className(state)) : cn(base, className);
}
