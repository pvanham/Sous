import { useMemo } from "react";
import { FlatList, View } from "react-native";
import { useAuth } from "@clerk/clerk-expo";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { ScreenWrapper } from "@/components/ui/screen-wrapper";
import { StyledText } from "@/components/ui/text";
import { fetchAnnouncements } from "../api";
import { AnnouncementCard } from "../components/announcement-card";
import { AnnouncementEmptyState } from "../components/announcement-empty-state";

export function AnnouncementsListScreen() {
  const { userId } = useAuth();
  const router = useRouter();

  const announcementsQuery = useQuery({
    queryKey: ["announcements", userId, "list", "active"],
    queryFn: () => fetchAnnouncements({ lifecycle: "active" }),
    enabled: Boolean(userId),
  });

  const items = announcementsQuery.data ?? [];
  const unreadCount = useMemo(
    () => items.filter((item) => item.acknowledgment?.readAt === null || item.acknowledgment === null)
      .length,
    [items]
  );

  return (
    <ScreenWrapper includeTopInset className="pt-2">
      <View className="mb-4">
        <StyledText variant="title" className="mb-1">
          Announcements
        </StyledText>
        <StyledText variant="caption">
          {unreadCount} unread
        </StyledText>
      </View>

      <FlatList
        data={items}
        keyExtractor={(item) => item.announcement.id}
        showsVerticalScrollIndicator={false}
        contentContainerClassName="pb-8"
        refreshing={announcementsQuery.isFetching}
        onRefresh={() => {
          void announcementsQuery.refetch();
        }}
        renderItem={({ item }) => (
          <AnnouncementCard
            item={item}
            onPress={() =>
                  router.push(`/announcements/${item.announcement.id}` as never)
            }
          />
        )}
        ItemSeparatorComponent={() => <View className="h-3" />}
        ListEmptyComponent={
          <AnnouncementEmptyState
            loading={announcementsQuery.isLoading}
            error={announcementsQuery.isError}
            emptyCopy="No active announcements right now."
          />
        }
      />
    </ScreenWrapper>
  );
}
