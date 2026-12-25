import { Component, type ReactNode } from "react";

interface GuardProps {
  /** What failed, and `null` once something else is tried. */
  onProblem(problem: Error | null): void;
  /** What is shown, as the page gave it: after a failure, another one is tried. */
  shows: ReactNode;
  children: ReactNode;
}

/** A model that cannot be shown is no reason for the page around it to go, nor for the next one not to be shown. */
export class Guard extends Component<GuardProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: Error) {
    this.props.onProblem(error);
  }

  override componentDidUpdate(before: GuardProps, { failed }: { failed: boolean }) {
    if (!failed || before.shows === this.props.shows) return;
    this.setState({ failed: false });
    this.props.onProblem(null);
  }

  override render() {
    return this.state.failed ? null : this.props.children;
  }
}
