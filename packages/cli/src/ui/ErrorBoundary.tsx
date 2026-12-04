import { logWarning } from "@jazz/adapters/logger";
import { Box, Text } from "ink";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { errorTypeOf } from "../utils/error-type";
import { THEME } from "./theme";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Optional fallback to render when an error occurs */
  fallback?: ReactNode;
  /** Optional callback when an error is caught */
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

/**
 * Error Boundary component for Ink UI.
 *
 * Catches JavaScript errors anywhere in the child component tree,
 * logs those errors, and displays a fallback UI instead of crashing.
 *
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    // Update state so the next render shows the fallback UI
    return { hasError: true, error };
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    logWarning("Ink UI component failed; showing the fallback", {
      errorType: errorTypeOf(error),
      componentStack: errorInfo.componentStack ?? null,
    });
    // Call optional error callback
    this.props.onError?.(error, errorInfo);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      // Render custom fallback if provided
      if (this.props.fallback) {
        return this.props.fallback;
      }

      // Default fallback UI for terminal
      return (
        <Box
          flexDirection="column"
          padding={1}
        >
          <Text
            color={THEME.error}
            bold
          >
            ⚠️ An error occurred
          </Text>
          <Box marginTop={1}>
            <Text color={THEME.muted}>{this.state.error?.message || "Unknown error"}</Text>
          </Box>
          <Box marginTop={1}>
            <Text color={THEME.warning}>Please try again or restart the application.</Text>
          </Box>
        </Box>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
