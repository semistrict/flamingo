import { Button, Card, Row, Stack } from "flamingo/react";

const UNAPPROVED =
  "A maintainer needs to approve read-only access to Google Calendar. Select Set up Google Calendar to request approval and connect your account right here.";
const DISCONNECTED = "Approve read-only access to show events from your Google Calendar.";

/** Shown until there are events to show: what is missing, and the button for it. */
export function Setup({ approved, error, connect, onCheck }) {
  return (
    <Card className="setup">
      <div className="fl-card-body">
        <Stack gap="sm">
          <h2>Connect your calendar</h2>
          {error ? <p role="alert">{error.message} Check your connection and try again.</p> : <p>{approved ? DISCONNECTED : UNAPPROVED}</p>}
          <Row gap="sm">
            <Button variant="primary" size="sm" disabled={connect.pending} onClick={() => connect.run()}>
              {approved || error ? "Connect Google Calendar" : "Set up Google Calendar"}
            </Button>
            {(!approved || error) && (
              <Button size="sm" onClick={onCheck}>
                Check again
              </Button>
            )}
          </Row>
        </Stack>
      </div>
    </Card>
  );
}
