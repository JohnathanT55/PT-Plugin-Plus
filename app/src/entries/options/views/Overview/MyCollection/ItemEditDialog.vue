<script setup lang="ts">
import { useI18n } from "vue-i18n";

export interface ICollectionItemFormModel {
  title: string;
  subTitle: string;
  imdbId: string;
  doubanId: string;
}

const showDialog = defineModel<boolean>({ required: true });
const itemForm = defineModel<ICollectionItemFormModel>("form", { required: true });

defineProps<{
  valid: boolean;
}>();

const emit = defineEmits<{
  (event: "save"): void;
}>();

const { t } = useI18n();
</script>

<template>
  <v-dialog v-if="showDialog" v-model="showDialog" :aria-label="t('MyCollection.editItem')" max-width="680">
    <v-card>
      <v-toolbar color="primary" density="compact" :title="t('MyCollection.editItem')" />
      <v-card-text class="pt-5">
        <v-text-field v-model="itemForm.title" :label="t('MyCollection.headers.title')" autofocus />
        <v-text-field v-model="itemForm.subTitle" :label="t('MyCollection.subTitle')" />
        <v-row>
          <v-col cols="12" sm="6">
            <v-text-field
              v-model="itemForm.imdbId"
              label="IMDb ID"
              :rules="[(value) => !value || /^tt\d+$/i.test(value.trim()) || t('MyCollection.invalidImdbId')]"
            />
          </v-col>
          <v-col cols="12" sm="6">
            <v-text-field
              v-model="itemForm.doubanId"
              :label="t('MyCollection.doubanId')"
              :rules="[(value) => !value || /^\d+$/.test(value.trim()) || t('MyCollection.invalidDoubanId')]"
            />
          </v-col>
        </v-row>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="showDialog = false">{{ t("common.dialog.cancel") }}</v-btn>
        <v-btn color="primary" :disabled="!valid" @click="emit('save')">{{ t("common.save") }}</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
