/** What is Flamingo's own: people, what they say, what is live, and outside APIs. */
import { useState } from "react";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Avatar,
  AvatarFallback,
  AvatarGroup,
  AvatarGroupCount,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
  Comment,
  CommentForm,
  ConnectApi,
  Field,
  FieldLabel,
  LiveStatus,
  PageAction,
  PageDescription,
  PageHeader,
  PageTitle,
  Row,
  Stack,
  User,
  UserAvatar,
  useApi,
  useLive,
  WhoIsHere,
  type UserMarker,
} from "../src/index.ts";
import { UserPicker } from "../src/combobox/index.ts";
import { Icon } from "../src/components/icon.tsx";

const NAMES = ["Ada", "Ben Okri", "Cy Twombly", "Dee", "Eve Arnold", "Finn", "李 小龙"];
const VARIANTS = ["default", "info", "success", "warning", "destructive"] as const;
const ICONS = { default: "info", info: "info", success: "success", warning: "warning", destructive: "error" } as const;

export function Flamingo() {
  const tasks = useLive("tasks");
  const calendar = useApi("calendar", { reason: "Show your week" });
  const [owner, setOwner] = useState<UserMarker | null>({ $user: "usr_2", name: "Ben Okri" });
  const [reviewers, setReviewers] = useState<UserMarker[]>([{ $user: "usr_1", name: "Ada" }, { $user: "usr_3", name: "Someone whose name is so long that it does not fit beside anything" }]);
  const [said, setSaid] = useState<string[]>([]);
  return (
    <Stack>
      <PageHeader>
        <PageTitle>
          Flamingo's own <LiveStatus of={tasks} />
        </PageTitle>
        <PageDescription>People, what they say, and what is behind the page</PageDescription>
        <PageAction>
          <WhoIsHere />
          <Button size="sm">New task</Button>
        </PageAction>
      </PageHeader>
      <ConnectApi api={calendar} title="See your own week">
        These events are made up. Sign in to Google to see yours.
      </ConnectApi>
      <Card>
        <CardHeader>
          <CardTitle>People</CardTitle>
          <CardAction>
            <AvatarGroup size="sm">
              {NAMES.slice(0, 3).map((name) => <UserAvatar key={name} of={name} />)}
              <AvatarGroupCount>+4</AvatarGroupCount>
            </AvatarGroup>
          </CardAction>
        </CardHeader>
        <CardContent>
          <Stack>
            <Row>
              {NAMES.map((name) => <User key={name} of={name} />)}
              <User of={null} none="Unassigned" />
              <User of={{ id: "usr_2", name: "Ben Okri", agentName: "Coder" }} />
            </Row>
            <Row>
              <UserAvatar of="Ada" size="sm" />
              <UserAvatar of="Ada" />
              <UserAvatar of={{ id: "usr_2", name: "Ben Okri", agentName: "Coder" }} size="lg" />
              <UserAvatar of={null} />
              <Avatar>
                <AvatarFallback>?</AvatarFallback>
              </Avatar>
              <div style={{ width: 160 }}>
                <User of="Someone whose name is so long that it does not fit beside anything" />
              </div>
              <span className="fl-muted">Text that matters less</span>
            </Row>
            <Field>
              <FieldLabel>Owner</FieldLabel>
              <UserPicker value={owner} onValueChange={setOwner} />
            </Field>
            <Field>
              <FieldLabel>Reviewers</FieldLabel>
              <UserPicker multiple value={reviewers} onValueChange={setReviewers} />
            </Field>
          </Stack>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Comments</CardTitle>
        </CardHeader>
        <CardContent>
          <Stack gap="sm">
            <Comment by={{ $user: "usr_2", name: "Ben Okri" }} at={Date.now() - 7_200_000} action={<Button variant="ghost" size="xs">Delete</Button>}>
              {"The paint is **still wet**.\nLeave it until tomorrow:\n\n- the gate\n- the north side"}
            </Comment>
            <Comment by={{ id: "usr_1", name: "Ada", agentName: "Coder" }} at={Date.now() - 60_000} note={<Badge variant="success">Answer</Badge>}>
              Tomorrow it rains.
            </Comment>
            {said.map((text) => <Comment key={text} by={{ $user: "caller" }} at={Date.now()}>{text}</Comment>)}
            <CommentForm onSend={(text) => setSaid([...said, text])} />
          </Stack>
        </CardContent>
      </Card>
      <Stack gap="sm">
        {VARIANTS.map((variant) => (
          <Alert key={variant} variant={variant}>
            <Icon name={ICONS[variant]} />
            <AlertTitle>The {variant} one</AlertTitle>
            <AlertDescription>What happened, and what can be done about it, in a sentence that is long enough for two lines on a phone.</AlertDescription>
            {variant === "destructive" && (
              <AlertAction>
                <Button size="sm" variant="outline">Try again</Button>
              </AlertAction>
            )}
          </Alert>
        ))}
        <Alert variant="warning">
          Only words, with <b>some</b> of them bold and <a href="/tasks">a link</a>.
        </Alert>
      </Stack>
    </Stack>
  );
}
