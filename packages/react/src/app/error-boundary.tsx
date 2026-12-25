import { Component, type ReactNode } from "react";
import { toFlamingoError } from "@flamingo/client";
import { Button } from "../components/button.tsx";
import { Empty } from "../components/empty.tsx";

interface ErrorBoundaryProps {
  /** Something failed: whatever can be mended by itself should be by the time the viewer tries again. */
  onError(): void;
  /** Before showing the app again: forget what failed. */
  onRetry(): void;
  children: ReactNode;
}

/** What the viewer sees when the app throws, instead of a blank page. React logs the error itself. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, { error: unknown; failed: boolean }> {
  override state = { error: null as unknown, failed: false };

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  override componentDidCatch() {
    this.props.onError();
  }

  #retry = () => {
    this.props.onRetry();
    this.setState({ error: null, failed: false });
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const { message, hint, code } = toFlamingoError(this.state.error);
    return (
      <Empty className="fl-app-message" role="alert">
        <strong>This page ran into a problem</strong>
        <span>{message}</span>
        {/* An unknown error's hint is a default that says nothing about this one. */}
        {hint && code !== "INTERNAL_ERROR" ? <span>{hint}</span> : null}
        <Button size="sm" variant="outline" onClick={this.#retry}>
          Try again
        </Button>
      </Empty>
    );
  }
}
