import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  answerRpc, boardRpc, doneRpc, noteRpc, projectsRpc, promptRpc, snapshotRpc, stopRpc, terminalRpc,
  type Interaction, type TerminalSnapshot,
} from "../shared/dashboard.ts";

type Theme = PluginScreenProps["theme"];
const panel = (theme: Theme) => ({ backgroundColor: theme.colors.surface1, borderRadius: 10, padding: 14, gap: 8 });
const row = { flexDirection: "row", flexWrap: "wrap", gap: 8 } as const;
const query = "tp-dashboard";
const poll = 3_000;
const tabs = ["Threads", "Inbox", "Activity"] as const;
const groups = [
  ["waiting-on-you", "Needs input"], ["ready-for-review", "Ready for review"], ["landing", "Landing"],
  ["working", "Working"], ["idle", "Idle"], ["deferred", "Deferred"], ["resolved", "Resolved"],
] as const;

function Button({ theme, label, onPress, primary, disabled }: {
  theme: Theme; label: string; onPress: () => void; primary?: boolean; disabled?: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
      style={{ paddingVertical: 8, paddingHorizontal: 12, borderRadius: 7,
        backgroundColor: primary ? theme.colors.accent : theme.colors.surface1, opacity: disabled ? 0.45 : 1 }}>
      <Text style={{ color: primary ? theme.colors.accentForeground : theme.colors.foreground, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

function Entry({ theme, placeholder, text, onChange }: {
  theme: Theme; placeholder: string; text: string; onChange: (text: string) => void;
}) {
  return <TextInput accessibilityLabel={placeholder} multiline placeholder={placeholder} placeholderTextColor={theme.colors.foreground}
    value={text} onChangeText={onChange} style={{
      padding: 10, minHeight: 42, borderRadius: 7, color: theme.colors.foreground, backgroundColor: theme.colors.surface0,
    }} />;
}

function useAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (act: () => Promise<string>) => act(),
    onSettled: () => { void client.invalidateQueries({ queryKey: [query] }); },
  });
}

function InteractionCard({ theme, request, disabled, answer }: {
  theme: Theme; request: Interaction; disabled: boolean; answer: (kind: "option" | "text", text: string) => void;
}) {
  const [value, setValue] = useState("");
  const fields = Object.keys(request.schema?.properties ?? {});
  const form = request.kind === "input" && request.mode === "form";
  const emptyForm = form && fields.length === 0;
  const caption = request.title ?? request.message ?? (request.kind === "permission" ? "Approval" : "Question");
  return (
    <View style={{ ...panel(theme), borderLeftWidth: 3, borderLeftColor: theme.colors.accent }}>
      <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>{caption}</Text>
      {form && !emptyForm && <>
        <Text selectable style={{ color: theme.colors.foreground, opacity: 0.75 }}>{JSON.stringify(request.schema, null, 2)}</Text>
        <Entry theme={theme} placeholder={fields.length === 1 ? fields[0] : "JSON object"} text={value} onChange={setValue} />
      </>}
      <View style={row}>
        {request.kind === "permission" ? (request.options ?? []).map(({ optionId, name }) =>
          <Button key={optionId} theme={theme} label={name} disabled={disabled} onPress={() => answer("option", optionId)} />
        ) : <>
          <Button theme={theme} label="Submit answer" primary disabled={disabled}
            onPress={() => form ? answer("text", emptyForm ? "{}" : value) : answer("option", "accept")} />
          <Button theme={theme} label="Decline" disabled={disabled} onPress={() => answer("option", "decline")} />
        </>}
      </View>
    </View>
  );
}

function LaunchPanel({ data, screen }: { data: TerminalSnapshot; screen: PluginScreenProps }) {
  const { theme, navigation } = screen;
  const terminal = useRpc(terminalRpc);
  const prompt = useRpc(promptRpc);
  const stop = useRpc(stopRpc);
  const answer = useRpc(answerRpc);
  const note = useRpc(noteRpc);
  const [draft, setDraft] = useState("");
  const [noteText, setNoteText] = useState("");
  const action = useAction();
  const { project, owner, launchId, state, title, turn } = data;
  const launch = { project, owner, launchId };
  const active = Boolean(launchId) && ["starting", "working", "idle", "blocked"].includes(state);
  const disabled = !active || action.isPending;
  return (
    <>
      <View style={panel(theme)}>
        <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "700" }}>{title}</Text>
        <Text selectable style={{ color: theme.colors.foreground, opacity: 0.7 }}>{owner} · {state}{launchId ? " · " + launchId : ""}</Text>
        {data.notice && <Text style={{ color: theme.colors.foreground }}>{data.notice}</Text>}
        <View style={row}>
          <Button theme={theme} label="Open terminal" primary disabled={disabled} onPress={() => action.mutate(async () => {
            const view = await terminal(launch);
            navigation?.openWorkspace({ workspaceId: view.workspace, serverId: view.machine });
            return "Select the terminal " + view.name + " in workspace " + view.workspace + ".";
          })} />
          <Button theme={theme} label="Stop turn" disabled={disabled || !turn} onPress={() => {
            if (turn) action.mutate(async () => (await stop({ ...launch, turn })).state);
          }} />
        </View>
        {active && <>
          <Entry theme={theme} placeholder="Message" text={draft} onChange={setDraft} />
          <View style={row}><Button theme={theme} label="Send" disabled={disabled || !draft.trim()} onPress={() => action.mutate(async () => {
            const result = await prompt({ ...launch, text: draft });
            setDraft("");
            return "Prompt " + result.state;
          })} /></View>
        </>}
      </View>
      {action.isError && <Text selectable accessibilityRole="alert" style={{ color: theme.colors.foreground }}>{action.error.message}</Text>}
      {action.data && <Text selectable style={{ color: theme.colors.foreground }}>{action.data}</Text>}
      {data.interactions.map((request) => <InteractionCard key={request.id} theme={theme} request={request} disabled={disabled}
        answer={(kind, value) => action.mutate(async () => "Interaction " + (await answer({ ...launch, id: request.id, kind, value })).state)} />)}
      {data.report && <Text selectable style={{ ...panel(theme), color: theme.colors.foreground }}>{data.report}</Text>}
      {owner !== "coordinator" && <View style={panel(theme)}>
        <Entry theme={theme} placeholder="Activity note" text={noteText} onChange={setNoteText} />
        <View style={row}><Button theme={theme} label="Add note" disabled={action.isPending || !noteText.trim()} onPress={() => action.mutate(async () => {
          await note({ project, id: owner, text: noteText });
          setNoteText("");
          return "Activity updated";
        })} /></View>
      </View>}
    </>
  );
}

export function BoardScreen(screen: PluginScreenProps) {
  const { theme, layout } = screen;
  const [project, selectProject] = useState<string>();
  const [owner, selectOwner] = useState<string>();
  const [tab, selectTab] = useState<(typeof tabs)[number]>("Threads");
  const projectsRpcCall = useRpc(projectsRpc);
  const boardRpcCall = useRpc(boardRpc);
  const read = useRpc(snapshotRpc);
  const done = useRpc(doneRpc);
  const activity = useAction();
  const projects = useQuery({ queryKey: [query, "projects"], queryFn: () => projectsRpcCall({}), refetchInterval: poll });
  const slug = project ?? projects.data?.[0]?.slug ?? "";
  const board = useQuery({ queryKey: [query, "board", slug], queryFn: () => boardRpcCall({ project: slug }), enabled: !!slug, refetchInterval: poll });
  const detail = useQuery({ queryKey: [query, "launch", slug, owner], queryFn: () => read({ project: slug, owner: owner ?? "" }),
    enabled: !!slug && !!owner, refetchInterval: poll });
  const data = board.data;
  const fg = { color: theme.colors.foreground } as const;
  const secondary = { ...fg, opacity: 0.7 };
  const error = projects.error ?? board.error ?? detail.error ?? activity.error;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ gap: 14, padding: layout.compact ? 12 : 22 }}>
      <View style={row}>
        {projects.data?.map((item) => <Button key={item.slug} theme={theme} label={item.name} primary={slug === item.slug}
          onPress={() => { selectProject(item.slug); selectOwner(undefined); }} />)}
      </View>
      {error && <Text selectable accessibilityRole="alert" style={fg}>{error.message}</Text>}
      {(projects.isLoading || board.isLoading) && <Text style={secondary}>Loading projects…</Text>}
      {projects.data?.length === 0 && <Text style={secondary}>No projects in this TP root.</Text>}
      {data && <>
        <View>
          <Text style={{ ...fg, fontSize: 26, fontWeight: "700" }}>{data.settings.name || data.slug}</Text>
          {data.settings.goal && <Text style={secondary}>{data.settings.goal}</Text>}
        </View>
        <View style={row}>
          {tabs.map((item) => <Button key={item} theme={theme} label={item} primary={tab === item}
            onPress={() => { selectTab(item); selectOwner(undefined); }} />)}
        </View>
        {tab === "Threads" && (owner ? <>
          <View style={row}><Button theme={theme} label="Back to threads" onPress={() => selectOwner(undefined)} /></View>
          {detail.isLoading && <Text style={secondary}>Loading launch…</Text>}
          {detail.data && <LaunchPanel key={slug + "/" + owner + "/" + detail.data.launchId} data={detail.data} screen={screen} />}
        </> : <>
          <Pressable style={panel(theme)} accessibilityRole="button" onPress={() => selectOwner("coordinator")}>
            <Text style={{ ...fg, fontWeight: "700" }}>Coordinator</Text>
            <Text style={secondary}>{data.coordinator.profile} · {data.coordinator.state}</Text>
          </Pressable>
          {groups.map(([group, label]) => {
            const threads = data.threads.filter((thread) => thread.group === group);
            if (!threads.length) return null;
            return <View key={group} style={{ gap: 8 }}>
              <Text style={{ ...fg, fontWeight: "700" }}>{label}</Text>
              {threads.map((thread) => <Pressable key={thread.id} style={panel(theme)} accessibilityRole="button" onPress={() => selectOwner(thread.id)}>
                <Text style={{ ...fg, fontWeight: "600" }}>{thread.title}</Text>
                <Text style={secondary}>{[thread.id, thread.profile, thread.live.state].filter(Boolean).join(" · ")}</Text>
                {thread.progress && <Text style={secondary}>{thread.progress.percent}% · {thread.progress.activity}</Text>}
              </Pressable>)}
            </View>;
          })}
        </>)}
        {tab === "Inbox" && (data.inbox.length ? data.inbox.map((item) => <View key={item.id} style={panel(theme)}>
          <Text style={{ ...fg, fontWeight: "600" }}>{item.summary}</Text>
          {item.body && <Text selectable style={secondary}>{item.body}</Text>}
          <View style={row}><Button theme={theme} label="Mark done" disabled={activity.isPending}
            onPress={() => activity.mutate(async () => (await done({ project: slug, id: item.id })).count ? "Marked done" : "Already handled")} /></View>
        </View>) : <Text style={secondary}>Inbox is empty.</Text>)}
        {tab === "Activity" && (data.activity.length ? data.activity.map((item) => <Pressable key={item.id} style={panel(theme)}
          accessibilityRole="button" onPress={() => { selectTab("Threads"); selectOwner(item.id); }}>
          <Text style={{ ...fg, fontWeight: "600" }}>{item.title}</Text>
          {item.question && <Text style={fg}>{item.question}</Text>}
          {item.focus && <Text style={secondary}>{item.focus}</Text>}
          {item.latest && <Text style={secondary}>{item.latest.text}</Text>}
        </Pressable>) : <Text style={secondary}>No thread activity yet.</Text>)}
      </>}
    </ScrollView>
  );
}
