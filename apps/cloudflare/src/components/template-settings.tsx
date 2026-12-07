import { useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Globe, LayoutTemplate, Loader2, Save, Trash2, Users } from "lucide-react";
import { CUSTOMER_KEY_TEMPLATE_NOTICE, MAX_TEMPLATE_RECORDS, type DatabaseTemplateInfo } from "@flamingo/protocol";
import { saveInspectorTemplate } from "@/server/inspector-fns.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import { CopyableId } from "@/components/copyable-id";
import { whilePending } from "@/lib/pending.ts";

interface TemplateSettingsProps {
  databaseId: string;
  databaseName: string;
  totalRecords: number;
  /** The organization's own KMS key wraps the database's data key (sharing it is shown with its consequence). */
  customerManagedKey: boolean;
  initialTemplate: DatabaseTemplateInfo | null;
}

/** Share a database as a template: org members can then create copies of it from the console. */
export function TemplateSettings({ databaseId, databaseName, totalRecords, customerManagedKey, initialTemplate }: TemplateSettingsProps) {
  const saveTemplateFn = useServerFn(saveInspectorTemplate);
  const [template, setTemplate] = useState(initialTemplate);
  const [title, setTitle] = useState(initialTemplate?.title ?? databaseName);
  const [description, setDescription] = useState(initialTemplate?.description ?? "");
  const [saving, setSaving] = useState<"save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const dirty = !template || title.trim() !== template.title || description.trim() !== template.description;
  const tooLarge = totalRecords > MAX_TEMPLATE_RECORDS;
  const templateRef = template ? `${template.orgId}/${template.databaseId}` : null;

  async function save(next: { title: string; description: string } | null) {
    setError(null);
    await whilePending(
      (on) => setSaving(on ? (next ? "save" : "remove") : null),
      async () => {
        const res = await saveTemplateFn({ data: { databaseId, template: next } });
        if (!res.ok) {
          setError(res.error);
          return;
        }
        setTemplate(res.template);
        if (res.template) {
          setTitle(res.template.title);
          setDescription(res.template.description);
        }
        toastManager.add({
          title: !next ? "Stopped sharing as a template" : template ? "Template updated" : "Shared as a template",
          type: "success",
        });
      },
    );
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim() || saving) return;
    void save({ title: title.trim(), description: description.trim() });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <LayoutTemplate className="size-4 text-primary" />
          Template
          {template?.visibility === "public" ? (
            <Badge variant="success">
              <Globe className="size-3" />
              Public
            </Badge>
          ) : template ? (
            <Badge variant="secondary">
              <Users className="size-3" />
              Shared with your organization
            </Badge>
          ) : (
            <Badge variant="outline">Not shared</Badge>
          )}
        </CardTitle>
        <CardDescription>
          Members of your organization can create their own copy of a template database: its Security Rules, index
          settings, documents and assets. Changes you make here later never affect existing copies.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {template?.visibility === "public" && (
          <Alert>
            <span>
              Every signed-in Flamingo user can use this template. Editing the title or description keeps it public;
              stopping sharing removes it for everyone.
            </span>
          </Alert>
        )}
        {customerManagedKey && (
          <Alert>
            <span>{CUSTOMER_KEY_TEMPLATE_NOTICE}</span>
          </Alert>
        )}
        {tooLarge && (
          <Alert variant="destructive">
            <span>
              This database has {totalRecords.toLocaleString()} documents; templates are limited to{" "}
              {MAX_TEMPLATE_RECORDS.toLocaleString()}, so creating a copy will fail until it is smaller.
            </span>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive">
            <span>{error}</span>
          </Alert>
        )}

        <form onSubmit={handleSubmit} className="max-w-2xl space-y-3">
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Title</span>
            <Input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} disabled={saving !== null} />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Description</span>
            <Textarea
              value={description}
              maxLength={2000}
              rows={3}
              placeholder="What the template sets up and how to use it."
              onChange={(e) => setDescription(e.target.value)}
              disabled={saving !== null}
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={saving !== null || !title.trim() || !dirty}>
              {saving === "save" ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
              <span>{template ? "Save changes" : "Share with organization"}</span>
            </Button>
            {template && (
              <Button type="button" variant="outline" disabled={saving !== null} onClick={() => void save(null)}>
                {saving === "remove" ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
                <span>Stop sharing</span>
              </Button>
            )}
          </div>
        </form>

        {templateRef && (
          <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3 text-xs">
            <div className="text-muted-foreground">
              Create a copy from the console, or with{" "}
              <code className="font-mono">database_manage(&#123; action: "create", template: "{templateRef}" &#125;)</code> over MCP.
            </div>
            <div className="flex items-center">
              <CopyableId value={templateRef} label="template ID" className="text-foreground" />
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
