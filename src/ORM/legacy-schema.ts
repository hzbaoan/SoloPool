// Captured from the unmodified original version; no automatic schema inference.
export const LEGACY_SCHEMA = {
  "schema": [
    {
      "type": "table",
      "name": "address_settings_entity",
      "tbl_name": "address_settings_entity",
      "sql": "CREATE TABLE \"address_settings_entity\" (\"deletedAt\" datetime, \"createdAt\" datetime NOT NULL DEFAULT (datetime('now')), \"updatedAt\" datetime NOT NULL DEFAULT (datetime('now')), \"address\" varchar(62) PRIMARY KEY NOT NULL, \"shares\" integer NOT NULL DEFAULT (0), \"bestDifficulty\" real NOT NULL DEFAULT (0), \"bestDifficultyUserAgent\" varchar)"
    },
    {
      "type": "table",
      "name": "blocks_entity",
      "tbl_name": "blocks_entity",
      "sql": "CREATE TABLE \"blocks_entity\" (\"deletedAt\" datetime, \"createdAt\" datetime NOT NULL DEFAULT (datetime('now')), \"updatedAt\" datetime NOT NULL DEFAULT (datetime('now')), \"id\" integer PRIMARY KEY AUTOINCREMENT NOT NULL, \"height\" integer NOT NULL, \"minerAddress\" varchar(62) NOT NULL, \"worker\" varchar NOT NULL, \"sessionId\" varchar(16) NOT NULL, \"blockData\" varchar NOT NULL, \"hash\" varchar, \"confirmations\" integer NOT NULL DEFAULT (0), \"status\" varchar NOT NULL DEFAULT ('accepted'), \"rewardSatoshis\" integer)"
    },
    {
      "type": "table",
      "name": "client_entity",
      "tbl_name": "client_entity",
      "sql": "CREATE TABLE \"client_entity\" (\"deletedAt\" datetime, \"createdAt\" datetime NOT NULL DEFAULT (datetime('now')), \"updatedAt\" datetime NOT NULL DEFAULT (datetime('now')), \"address\" varchar(62) NOT NULL, \"clientName\" varchar(64) NOT NULL, \"sessionId\" varchar(16) NOT NULL, \"userAgent\" varchar(128), \"startTime\" datetime NOT NULL, \"bestDifficulty\" real NOT NULL DEFAULT (0), \"hashRate\" integer NOT NULL DEFAULT (0), PRIMARY KEY (\"address\", \"clientName\", \"sessionId\")) WITHOUT ROWID"
    },
    {
      "type": "table",
      "name": "client_statistics_entity",
      "tbl_name": "client_statistics_entity",
      "sql": "CREATE TABLE \"client_statistics_entity\" (\"deletedAt\" datetime, \"createdAt\" datetime NOT NULL DEFAULT (datetime('now')), \"updatedAt\" datetime NOT NULL DEFAULT (datetime('now')), \"id\" integer PRIMARY KEY AUTOINCREMENT NOT NULL, \"address\" varchar(62) NOT NULL, \"clientName\" varchar NOT NULL, \"sessionId\" varchar(16) NOT NULL, \"time\" integer NOT NULL, \"shares\" real NOT NULL, \"acceptedCount\" integer NOT NULL DEFAULT (0))"
    },
    {
      "type": "index",
      "name": "IDX_5b38d02abcd76df0c3b6695a21",
      "tbl_name": "client_statistics_entity",
      "sql": "CREATE INDEX \"IDX_5b38d02abcd76df0c3b6695a21\" ON \"client_statistics_entity\" (\"address\", \"clientName\", \"sessionId\", \"time\") "
    },
    {
      "type": "index",
      "name": "IDX_7d081302c6f984f26f81caa5cc",
      "tbl_name": "client_statistics_entity",
      "sql": "CREATE INDEX \"IDX_7d081302c6f984f26f81caa5cc\" ON \"client_statistics_entity\" (\"time\") "
    }
  ],
  "columns": {
    "address_settings_entity": [
      {
        "cid": 0,
        "name": "deletedAt",
        "type": "datetime",
        "notnull": 0,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 1,
        "name": "createdAt",
        "type": "datetime",
        "notnull": 1,
        "dflt_value": "datetime('now')",
        "pk": 0
      },
      {
        "cid": 2,
        "name": "updatedAt",
        "type": "datetime",
        "notnull": 1,
        "dflt_value": "datetime('now')",
        "pk": 0
      },
      {
        "cid": 3,
        "name": "address",
        "type": "varchar(62)",
        "notnull": 1,
        "dflt_value": null,
        "pk": 1
      },
      {
        "cid": 4,
        "name": "shares",
        "type": "INTEGER",
        "notnull": 1,
        "dflt_value": "0",
        "pk": 0
      },
      {
        "cid": 5,
        "name": "bestDifficulty",
        "type": "REAL",
        "notnull": 1,
        "dflt_value": "0",
        "pk": 0
      },
      {
        "cid": 6,
        "name": "bestDifficultyUserAgent",
        "type": "varchar",
        "notnull": 0,
        "dflt_value": null,
        "pk": 0
      }
    ],
    "blocks_entity": [
      {
        "cid": 0,
        "name": "deletedAt",
        "type": "datetime",
        "notnull": 0,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 1,
        "name": "createdAt",
        "type": "datetime",
        "notnull": 1,
        "dflt_value": "datetime('now')",
        "pk": 0
      },
      {
        "cid": 2,
        "name": "updatedAt",
        "type": "datetime",
        "notnull": 1,
        "dflt_value": "datetime('now')",
        "pk": 0
      },
      {
        "cid": 3,
        "name": "id",
        "type": "INTEGER",
        "notnull": 1,
        "dflt_value": null,
        "pk": 1
      },
      {
        "cid": 4,
        "name": "height",
        "type": "INTEGER",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 5,
        "name": "minerAddress",
        "type": "varchar(62)",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 6,
        "name": "worker",
        "type": "varchar",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 7,
        "name": "sessionId",
        "type": "varchar(16)",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 8,
        "name": "blockData",
        "type": "varchar",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 9,
        "name": "hash",
        "type": "varchar",
        "notnull": 0,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 10,
        "name": "confirmations",
        "type": "INTEGER",
        "notnull": 1,
        "dflt_value": "0",
        "pk": 0
      },
      {
        "cid": 11,
        "name": "status",
        "type": "varchar",
        "notnull": 1,
        "dflt_value": "'accepted'",
        "pk": 0
      },
      {
        "cid": 12,
        "name": "rewardSatoshis",
        "type": "INTEGER",
        "notnull": 0,
        "dflt_value": null,
        "pk": 0
      }
    ],
    "client_entity": [
      {
        "cid": 0,
        "name": "deletedAt",
        "type": "datetime",
        "notnull": 0,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 1,
        "name": "createdAt",
        "type": "datetime",
        "notnull": 1,
        "dflt_value": "datetime('now')",
        "pk": 0
      },
      {
        "cid": 2,
        "name": "updatedAt",
        "type": "datetime",
        "notnull": 1,
        "dflt_value": "datetime('now')",
        "pk": 0
      },
      {
        "cid": 3,
        "name": "address",
        "type": "varchar(62)",
        "notnull": 1,
        "dflt_value": null,
        "pk": 1
      },
      {
        "cid": 4,
        "name": "clientName",
        "type": "varchar(64)",
        "notnull": 1,
        "dflt_value": null,
        "pk": 2
      },
      {
        "cid": 5,
        "name": "sessionId",
        "type": "varchar(16)",
        "notnull": 1,
        "dflt_value": null,
        "pk": 3
      },
      {
        "cid": 6,
        "name": "userAgent",
        "type": "varchar(128)",
        "notnull": 0,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 7,
        "name": "startTime",
        "type": "datetime",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 8,
        "name": "bestDifficulty",
        "type": "REAL",
        "notnull": 1,
        "dflt_value": "0",
        "pk": 0
      },
      {
        "cid": 9,
        "name": "hashRate",
        "type": "INTEGER",
        "notnull": 1,
        "dflt_value": "0",
        "pk": 0
      }
    ],
    "client_statistics_entity": [
      {
        "cid": 0,
        "name": "deletedAt",
        "type": "datetime",
        "notnull": 0,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 1,
        "name": "createdAt",
        "type": "datetime",
        "notnull": 1,
        "dflt_value": "datetime('now')",
        "pk": 0
      },
      {
        "cid": 2,
        "name": "updatedAt",
        "type": "datetime",
        "notnull": 1,
        "dflt_value": "datetime('now')",
        "pk": 0
      },
      {
        "cid": 3,
        "name": "id",
        "type": "INTEGER",
        "notnull": 1,
        "dflt_value": null,
        "pk": 1
      },
      {
        "cid": 4,
        "name": "address",
        "type": "varchar(62)",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 5,
        "name": "clientName",
        "type": "varchar",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 6,
        "name": "sessionId",
        "type": "varchar(16)",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 7,
        "name": "time",
        "type": "INTEGER",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 8,
        "name": "shares",
        "type": "REAL",
        "notnull": 1,
        "dflt_value": null,
        "pk": 0
      },
      {
        "cid": 9,
        "name": "acceptedCount",
        "type": "INTEGER",
        "notnull": 1,
        "dflt_value": "0",
        "pk": 0
      }
    ]
  }
} as const;
