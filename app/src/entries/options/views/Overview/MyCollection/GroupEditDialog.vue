<script setup lang="ts">
import { useI18n } from "vue-i18n";

export interface ICollectionGroupFormModel {
  name: string;
  color: string;
  description: string;
}

const showDialog = defineModel<boolean>({ required: true });
const groupForm = defineModel<ICollectionGroupFormModel>("form", { required: true });

defineProps<{
  editingGroupId?: string;
  colors: string[];
}>();

const emit = defineEmits<{
  (event: "save"): void;
}>();

const { t } = useI18n();
</script>

<template>
  <v-dialog
    v-if="showDialog"
    v-model="showDialog"
    :aria-label="editingGroupId ? t('MyCollection.editGroup') : t('MyCollection.addGroup')"
    max-width="540"
  >
    <v-card>
      <v-toolbar
        color="primary"
        density="compact"
        :title="editingGroupId ? t('MyCollection.editGroup') : t('MyCollection.addGroup')"
      />
      <v-card-text class="pt-5">
        <v-text-field v-model="groupForm.name" :label="t('common.name')" autofocus />
        <v-select v-model="groupForm.color" :items="colors" :label="t('MyCollection.groupColor')">
          <template #item="{ props, item }">
            <v-list-item v-bind="props">
              <template #prepend><v-icon icon="mdi-circle" :color="item.value" /></template>
            </v-list-item>
          </template>
        </v-select>
        <v-textarea v-model="groupForm.description" :label="t('MyCollection.groupDescription')" rows="2" />
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="showDialog = false">{{ t("common.dialog.cancel") }}</v-btn>
        <v-btn color="primary" :disabled="!groupForm.name.trim()" @click="emit('save')">{{ t("common.save") }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
