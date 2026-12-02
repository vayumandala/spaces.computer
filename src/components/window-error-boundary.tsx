"use client";

/**
 * Contains render errors to their window, so a record an app can't render
 * doesn't crash the whole desktop. The frame stays, so the window can still
 * be moved and closed.
 */

import { Component, type ReactNode } from "react";
import { useWindows, type OsWin } from "@/stores/windows";
import { ErrorLine } from "./error-line";
import { OsWindowFrame } from "./os-window";

interface Props {
  win: OsWin;
  front: boolean;
  children: ReactNode;
}

export class WindowErrorBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { win, front } = this.props;
    return (
      <OsWindowFrame
        id={win.id}
        x={win.x}
        y={win.y}
        z={win.z}
        front={front}
        width={win.w}
        height={win.h}
        max={win.max}
        label="Error"
        title="Error"
        onClose={() => useWindows.getState().close(win.id)}
      >
        <div className="p-4">
          <ErrorLine
            text="Couldn't display this window."
            detail={error.message}
            onRetry={() => this.setState({ error: null })}
          />
        </div>
      </OsWindowFrame>
    );
  }
}
