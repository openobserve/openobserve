import { computed } from "vue";
import { useStore } from "vuex";

export default function useIsMetaOrg() {
  const store = useStore();

  const isMetaOrg = computed(() => {
    const metaOrg = store.state.zoConfig?.meta_org;
    return !!metaOrg && store.state.selectedOrganization?.identifier === metaOrg;
  });

  // A meta org page redirects away unless the meta org is selected, so switch before pushing it.
  const selectMetaOrg = () => {
    const metaOrg = store.state.organizations?.find(
      (org: { identifier: string }) => org.identifier === store.state.zoConfig?.meta_org,
    );
    if (!metaOrg) return false;
    store.dispatch("setSelectedOrganization", {
      label: metaOrg.name,
      id: metaOrg.id,
      identifier: metaOrg.identifier,
      user_email: store.state.userInfo.email,
      ingest_threshold: metaOrg.ingest_threshold,
      search_threshold: metaOrg.search_threshold,
    });
    return true;
  };

  return {
    isMetaOrg,
    selectMetaOrg,
  };
}
