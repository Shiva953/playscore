"use client"

import Link from "next/link"
import {
  Toast,
  ToastDescription,
  ToastRegion,
  ToastTitle,
  toast,
  type ToastData,
} from "@ui-sdk/react/toast"
import { InfoIcon, TriangleAlertIcon } from "lucide-react"
import type { ReactNode } from "react"
import { PlayerAvatar } from "@/components/common/kit"
import { CheckDraw, CrossDraw, Spinner } from "@/components/ui/status"
import { cn } from "@/lib/utils"

/** A moment that is about you (your player scored, your order filled): the player's kit, one figure, a link. */
export interface MomentData {
  kind: "moment"
  playerId: string
  figure?: string
  tone?: "up" | "down" | "ink"
  href?: string
}

function isMoment(data: unknown): data is MomentData {
  return typeof data === "object" && data !== null && (data as MomentData).kind === "moment"
}

/** One vocabulary for "it landed" everywhere: the tick that draws itself, in the gain colour. */
function TypeIcon({ type }: { type: ToastData<ReactNode>["type"] }) {
  if (type === "success") return <CheckDraw ring className="size-[18px] shrink-0 text-up" />
  if (type === "error") return <CrossDraw className="size-4 shrink-0 text-down" />
  if (type === "loading") return <Spinner className="size-4 shrink-0 text-soft" />
  if (type === "info") return <InfoIcon aria-hidden className="size-4 shrink-0" />
  if (type === "warning") return <TriangleAlertIcon aria-hidden className="size-4 shrink-0" />
  return null
}

const figureTone = { up: "text-up", down: "text-down", ink: "text-ink" } as const

/**
 * Toasts are the same see-through glass as dialogs and menus, stacked bottom-right (above the tab bar on phones).
 * The stack peeks 12px per toast behind the newest and fans out on hover or focus.
 */
function Toaster() {
  return (
    <ToastRegion
      side="bottom"
      align="end"
      aria-label="Notifications"
      className="fixed right-6 bottom-6 h-(--toast-front-height) w-[356px] max-w-[calc(100vw-32px)] data-expanded:h-[calc(var(--toast-stack-height)+(var(--toast-count)-1)*12px)] max-md:right-4 max-md:bottom-[calc(76px+env(safe-area-inset-bottom))]"
    >
      {(t) => {
        const moment = isMoment(t.data) ? t.data : null
        return (
          <Toast
            className={cn(
              "[--y:calc(var(--toast-index)*-12px)] absolute inset-x-0 bottom-0 z-[calc(100-var(--toast-index))] flex h-(--toast-height) translate-x-(--toast-swipe-x,0px) translate-y-[calc(var(--y)+var(--toast-swipe-y,0px))] scale-[calc(1-var(--toast-index)*0.05)] items-center gap-3 overflow-hidden rounded-2xl border border-edge glass-overlay p-3 pr-4 text-ink shadow-[0_18px_40px_-12px_rgba(0,0,0,0.85)] transition-[translate,scale,opacity,height] duration-400 ease-out-strong select-none",
              "not-data-front:not-data-expanded:h-(--toast-front-height) data-expanded:scale-100 data-expanded:[--y:calc(-1*(var(--toast-offset)+var(--toast-index)*12px))]",
              "data-starting-style:transition-none data-starting-style:data-front:[--y:100%] data-starting-style:not-data-front:opacity-0 data-ending-style:opacity-0 data-swiping:transition-none motion-reduce:transition-opacity",
              moment && "[--kit-ring:var(--overlay)]"
            )}
          >
            {moment ? <PlayerAvatar id={moment.playerId} size={44} /> : <TypeIcon type={t.type} />}
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <ToastTitle className="text-[0.90625rem] font-medium text-pretty [overflow-wrap:anywhere]" />
              <ToastDescription className="text-[0.84375rem] text-soft" />
              {moment?.href ? (
                <Link
                  href={moment.href}
                  onClick={() => toast.dismiss(t.id)}
                  className="mt-0.5 w-fit text-[0.84375rem] text-soft underline decoration-control underline-offset-4 hover:text-ink"
                >
                  Open
                </Link>
              ) : null}
            </div>
            {moment?.figure ? (
              <span className={cn("fig shrink-0 text-[1.25rem] font-semibold", figureTone[moment.tone ?? "up"])}>
                {moment.figure}
              </span>
            ) : null}
          </Toast>
        )
      }}
    </ToastRegion>
  )
}

export { Toaster, toast }
