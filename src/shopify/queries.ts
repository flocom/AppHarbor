/** All fields verified against the Admin GraphQL schema (2026-10). */

export const INSTALLATION_QUERY = /* GraphQL */ `
  query AppHostInstallation {
    shop {
      id
      myshopifyDomain
    }
    currentAppInstallation {
      id
      app {
        handle
      }
      activeSubscriptions {
        id
        name
        status
        test
        trialDays
        currentPeriodEnd
        createdAt
      }
    }
  }
`;

export interface InstallationQueryResult {
  shop: { id: string; myshopifyDomain: string };
  currentAppInstallation: {
    id: string;
    app: { handle: string | null };
    activeSubscriptions: {
      id: string;
      name: string;
      status: string;
      test: boolean;
      trialDays: number;
      currentPeriodEnd: string | null;
      createdAt: string;
    }[];
  };
}

export const METAFIELDS_SET = /* GraphQL */ `
  mutation AppHostMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
        namespace
        key
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

export interface MetafieldsSetResult {
  metafieldsSet: {
    metafields: { id: string; namespace: string; key: string }[] | null;
    userErrors: { field: string[] | null; message: string; code: string | null }[];
  };
}

export const METAFIELDS_DELETE = /* GraphQL */ `
  mutation AppHostMetafieldsDelete($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) {
      deletedMetafields {
        key
        namespace
        ownerId
      }
      userErrors {
        field
        message
      }
    }
  }
`;

export interface MetafieldsDeleteResult {
  metafieldsDelete: {
    deletedMetafields: ({ key: string; namespace: string; ownerId: string } | null)[] | null;
    userErrors: { field: string[] | null; message: string }[];
  };
}
