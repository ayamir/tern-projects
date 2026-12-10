import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { BoardScreen } from "./client/board.tsx";

const screen = "tp-projects";

function BoardItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return <SidebarRow icon="ClipboardList" active={currentScreen?.screenId === screen} onPress={() => openScreen({ screenId: screen })} />;
}

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({ id: screen, title: "TP Projects", Component: BoardScreen });
  const removeItem = client.addSidebarHeaderItem({ id: screen, title: "TP Projects", Component: BoardItem });
  return () => { removeItem(); removeScreen(); };
}
