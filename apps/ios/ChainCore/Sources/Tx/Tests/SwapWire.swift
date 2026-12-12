// Unsigned Jupiter Build v2 fixtures rebound to the public Squads vector vault.
// Lookup contents and blockhash deliberately replaced. The independent expected
// bytes use @sqds/multisig 2.1.4 and @solana/web3.js with synthetic tables.
enum SwapWire {
    static let direct = #"""
        {
         "inputMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
         "outputMint": "So11111111111111111111111111111111111111112",
         "inAmount": "2000000",
         "outAmount": "34737528",
         "otherAmountThreshold": "34563841",
         "swapMode": "ExactIn",
         "slippageBps": 50,
         "priceImpactPct": "0.000203546077862319754418931",
         "routePlan": [
          {
           "percent": 100,
           "bps": 10000,
           "swapInfo": {
            "ammKey": "DbuvwPuLvH8uy2B1sKuu18aCd2QpCvfZdfDtdRZztBd2",
            "label": "1DEX",
            "inputMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "outputMint": "So11111111111111111111111111111111111111112",
            "inAmount": "2000000",
            "outAmount": "34737528"
           }
          }
         ],
         "computeBudgetInstructions": [
          {
           "programId": "ComputeBudget111111111111111111111111111111",
           "accounts": [],
           "data": "AxAnAAAAAAAA"
          }
         ],
         "setupInstructions": [
          {
           "programId": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
           "accounts": [
            {
             "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
             "isSigner": true,
             "isWritable": true
            },
            {
             "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
             "isSigner": false,
             "isWritable": true
            },
            {
             "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "So11111111111111111111111111111111111111112",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "11111111111111111111111111111111",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
             "isSigner": false,
             "isWritable": false
            }
           ],
           "data": "AQ=="
          }
         ],
         "swapInstruction": {
          "programId": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
          "accounts": [
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": true,
            "isWritable": false
           },
           {
            "pubkey": "FL5Lp8X3F9GDL4SuSPRXoNUKauUKWgZhsykMYphhdsth",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "So11111111111111111111111111111111111111112",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "5nmAbnjJfW1skrPvYjLTBNdhoKzJfznnbvDcM8G2U7Ki",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "DbuvwPuLvH8uy2B1sKuu18aCd2QpCvfZdfDtdRZztBd2",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "Enc6rB84ZwGxZU8aqAF41dRJxg3yesiJgD7uJFVhMraM",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "AHFAv95Z67xnPYuHTf5a9uMEHdXFvbQvwc4EazY3tpt7",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "HZ5JFB1ZoZs6NQLr7bb4MMEXDgty4Vs1ZghoyX35mNnV",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "FL5Lp8X3F9GDL4SuSPRXoNUKauUKWgZhsykMYphhdsth",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "DhqdGGgkAnj8AYqh2zbb8JRS3bfZZ8j2JQTQZ739moCk",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "52ZjrBJDGueUBegcdknHZcwa5bnAiJcAJ65hgymxDdRB",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           }
          ],
          "data": "u2T6zDHErxSAhB4AAAAAAHgNEgIAAAAAMgAAAAAAAQAAADAQJwAB"
         },
         "cleanupInstruction": {
          "programId": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          "accounts": [
           {
            "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": true,
            "isWritable": false
           }
          ],
          "data": "CQ=="
         },
         "otherInstructions": [],
         "tipInstruction": null,
         "addressesByLookupTableAddress": {
          "EMyPMBawgsAJ528GhvC4yfg96ixZzVeUN892FUospSpr": [
           "untrusted"
          ]
         },
         "transactionVersion": 0
        }
        """#
    static let directOuter = "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQADBzmgNQHm1NVRhd0NX9hH6zuXm7cqM0YGozdx2Btj9LAWkV7he2bUkDTvoytJNg5loYxn8yG/t9YRFkbf2pm4wtcD7q5kg8RvmoHO9i+dHgUQRVwMmAT0ylpDMo2VDNanTnvyPNdpHgYw9gDrbYgpy7FKoDkWrUkITYw1KoZQd130AwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAAGgcTOR+IjaLixVV7Ih68JLvx++7Zso/Uvv2jUrJy3qAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA7uF+cngFzE+klUnXg6iDLL+awMtPCchpZ+zFaL8qbRUEBAAFAkANAwAEAAkDAAAAAAAAAAAFBQECAAAG2wEw+k6o0OLa0wAAzAAAAAEBAAIbVnzHolb0NazB7e4pE+mIFW6W0vQgMm6mV33JFUpxQ4yXJY9OJInxuz0QKRSODYMLWhOZ2v8QhASOe9jb6fhZAwEGAAIACQoLAQABDBYAAwINCQsLDA4MDxAEEQUGAAMCBwgLJwC7ZPrMMcSvFICEHgAAAAAAeA0SAgAAAAAyAAAAAAABAAAAMBAnAAELAwIAAAEACQHGh00h0OEXgmobEVpbjG/ehMYsxVh5wq8hAMo3FP6RUwcABAoMDQ4PCQECAwYFBwgJCwAFBQEDAAAGEdw8SeAebE+fAQAAAAAAIAAAAA=="
    static let directInner = "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAIABAY5oDUB5tTVUYXdDV/YR+s7l5u3KjNGBqM3cdgbY/SwFhtWfMeiVvQ1rMHt7ikT6YgVbpbS9CAybqZXfckVSnFDAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAACMlyWPTiSJ8bs9ECkUjg2DC1oTmdr/EIQEjnvY2+n4WQbd9uHXZaGT2cvhRs7reawctIXtX1s3kTqM9YV+/wCpBHnVW/IxwG7udMVuzmgVB/2xst6j9I5RArHNola8E4/u4X5yeAXMT6SVSdeDqIMsv5rAy08JyGln7MVovyptFQUCAAUCwFwVAAIABQEAAAQAAwYBBgENDgQBAQUWAQcGDw0EBAUQBRESCBMJCgEHBgsMBCe7ZPrMMcSvFICEHgAAAAAAeA0SAgAAAAAyAAAAAAABAAAAMBAnAAEEAwYBAQEJAcaHTSHQ4ReCahsRWluMb96ExizFWHnCryEAyjcU/pFTBwAECgwNDg8HAQIFBwgJCw=="
    static let reverse = #"""
        {
         "inputMint": "So11111111111111111111111111111111111111112",
         "outputMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
         "inAmount": "10000000",
         "outAmount": "575879",
         "otherAmountThreshold": "573000",
         "swapMode": "ExactIn",
         "slippageBps": 50,
         "priceImpactPct": "0.00013275063298255350809122",
         "routePlan": [
          {
           "percent": 100,
           "bps": 10000,
           "swapInfo": {
            "ammKey": "DbuvwPuLvH8uy2B1sKuu18aCd2QpCvfZdfDtdRZztBd2",
            "label": "1DEX",
            "inputMint": "So11111111111111111111111111111111111111112",
            "outputMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "inAmount": "10000000",
            "outAmount": "575879"
           }
          }
         ],
         "computeBudgetInstructions": [
          {
           "programId": "ComputeBudget111111111111111111111111111111",
           "accounts": [],
           "data": "A0YEAAAAAAAA"
          }
         ],
         "setupInstructions": [
          {
           "programId": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
           "accounts": [
            {
             "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
             "isSigner": true,
             "isWritable": true
            },
            {
             "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
             "isSigner": false,
             "isWritable": true
            },
            {
             "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "So11111111111111111111111111111111111111112",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "11111111111111111111111111111111",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
             "isSigner": false,
             "isWritable": false
            }
           ],
           "data": "AQ=="
          },
          {
           "programId": "11111111111111111111111111111111",
           "accounts": [
            {
             "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
             "isSigner": true,
             "isWritable": true
            },
            {
             "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
             "isSigner": false,
             "isWritable": true
            }
           ],
           "data": "AgAAAICWmAAAAAAA"
          },
          {
           "programId": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
           "accounts": [
            {
             "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
             "isSigner": false,
             "isWritable": true
            }
           ],
           "data": "EQ=="
          },
          {
           "programId": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
           "accounts": [
            {
             "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
             "isSigner": true,
             "isWritable": true
            },
            {
             "pubkey": "FL5Lp8X3F9GDL4SuSPRXoNUKauUKWgZhsykMYphhdsth",
             "isSigner": false,
             "isWritable": true
            },
            {
             "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "11111111111111111111111111111111",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
             "isSigner": false,
             "isWritable": false
            }
           ],
           "data": "AQ=="
          }
         ],
         "swapInstruction": {
          "programId": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
          "accounts": [
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": true,
            "isWritable": false
           },
           {
            "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "FL5Lp8X3F9GDL4SuSPRXoNUKauUKWgZhsykMYphhdsth",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "So11111111111111111111111111111111111111112",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "5nmAbnjJfW1skrPvYjLTBNdhoKzJfznnbvDcM8G2U7Ki",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "DbuvwPuLvH8uy2B1sKuu18aCd2QpCvfZdfDtdRZztBd2",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "Enc6rB84ZwGxZU8aqAF41dRJxg3yesiJgD7uJFVhMraM",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "HZ5JFB1ZoZs6NQLr7bb4MMEXDgty4Vs1ZghoyX35mNnV",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "AHFAv95Z67xnPYuHTf5a9uMEHdXFvbQvwc4EazY3tpt7",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "FL5Lp8X3F9GDL4SuSPRXoNUKauUKWgZhsykMYphhdsth",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "GswwnegnBMWEuEsptDCBDmRB9YtG5zjetTSw7RunUQMY",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "DuFXxPxAyJhHj4gMpE8As1Ta4nSSVXv8xfEDRrWQmJ9G",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           }
          ],
          "data": "u2T6zDHErxSAlpgAAAAAAIfJCAAAAAAAMgAAAAAAAQAAADAQJwAB"
         },
         "cleanupInstruction": {
          "programId": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          "accounts": [
           {
            "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": true,
            "isWritable": false
           }
          ],
          "data": "CQ=="
         },
         "otherInstructions": [],
         "tipInstruction": null,
         "addressesByLookupTableAddress": {
          "EMyPMBawgsAJ528GhvC4yfg96ixZzVeUN892FUospSpr": [
           "untrusted"
          ]
         },
         "transactionVersion": 0
        }
        """#
    static let reverseOuter = "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQADBzmgNQHm1NVRhd0NX9hH6zuXm7cqM0YGozdx2Btj9LAWkV7he2bUkDTvoytJNg5loYxn8yG/t9YRFkbf2pm4wtcD7q5kg8RvmoHO9i+dHgUQRVwMmAT0ylpDMo2VDNanTnvyPNdpHgYw9gDrbYgpy7FKoDkWrUkITYw1KoZQd130AwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAAGgcTOR+IjaLixVV7Ih68JLvx++7Zso/Uvv2jUrJy3qAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA7uF+cngFzE+klUnXg6iDLL+awMtPCchpZ+zFaL8qbRUEBAAFAkANAwAEAAkDAAAAAAAAAAAFBQECAAAG/gEw+k6o0OLa0wAA7wAAAAEBAAIbVnzHolb0NazB7e4pE+mIFW6W0vQgMm6mV33JFUpxQ4yXJY9OJInxuz0QKRSODYMLWhOZ2v8QhASOe9jb6fhZBgEGAAIACQoLAQABCgIAAgwAAgAAAICWmAAAAAAACwECAQARAQYAAwAMCgsBAAENFgACAwkMCwsNDg0PEAQRBQYAAgMHCAsnALtk+swxxK8UgJaYAAAAAACHyQgAAAAAADIAAAAAAAEAAAAwECcAAQsDAgAAAQAJAcaHTSHQ4ReCahsRWluMb96ExizFWHnCryEAyjcU/pFTBwAECgwNDg8JAQIDBQYHCAkLAAUFAQMAAAYR3DxJ4B5sT58BAAAAAAAgAAAA"
    static let reverseInner = "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAIABQc5oDUB5tTVUYXdDV/YR+s7l5u3KjNGBqM3cdgbY/SwFhtWfMeiVvQ1rMHt7ikT6YgVbpbS9CAybqZXfckVSnFDAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAACMlyWPTiSJ8bs9ECkUjg2DC1oTmdr/EIQEjnvY2+n4WQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABt324ddloZPZy+FGzut5rBy0he1fWzeROoz1hX7/AKkEedVb8jHAbu50xW7OaBUH/bGy3qP0jlECsc2iVrwTj+7hfnJ4BcxPpJVJ14Oogyy/msDLTwnIaWfsxWi/Km0VCAIABQLAXBUAAgAFAQAABAADBgEHAQ4EBQEBBAIBBwwCAAAAgJaYAAAAAAAFAQcBEQMGAQgBDwQFAQEGFgEHCA4PBQUGEAYREgkTCgsBBwgMDQUnu2T6zDHErxSAlpgAAAAAAIfJCAAAAAAAMgAAAAAAAQAAADAQJwABBQMHAQEBCQHGh00h0OEXgmobEVpbjG/ehMYsxVh5wq8hAMo3FP6RUwcABAoMDQ4PBgEFBwgJCw=="
    static let shared = #"""
        {
         "inputMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
         "outputMint": "So11111111111111111111111111111111111111112",
         "inAmount": "2000000",
         "outAmount": "34740969",
         "otherAmountThreshold": "34567265",
         "swapMode": "ExactIn",
         "slippageBps": 50,
         "priceImpactPct": "0.0001030885546911614371612646",
         "routePlan": [
          {
           "percent": 100,
           "bps": 10000,
           "swapInfo": {
            "ammKey": "23XoPQqGw9WMsLoqTu8HMzJLD6RnXsufbKyWPLJywsCT",
            "label": "Byreal",
            "inputMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "outputMint": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
            "inAmount": "2000000",
            "outAmount": "2000675"
           }
          },
          {
           "percent": 100,
           "bps": 10000,
           "swapInfo": {
            "ammKey": "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF",
            "label": "Raydium CLMM",
            "inputMint": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
            "outputMint": "So11111111111111111111111111111111111111112",
            "inAmount": "2000675",
            "outAmount": "34740969"
           }
          }
         ],
         "computeBudgetInstructions": [
          {
           "programId": "ComputeBudget111111111111111111111111111111",
           "accounts": [],
           "data": "A2slAAAAAAAA"
          }
         ],
         "setupInstructions": [
          {
           "programId": "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
           "accounts": [
            {
             "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
             "isSigner": true,
             "isWritable": true
            },
            {
             "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
             "isSigner": false,
             "isWritable": true
            },
            {
             "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "So11111111111111111111111111111111111111112",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "11111111111111111111111111111111",
             "isSigner": false,
             "isWritable": false
            },
            {
             "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
             "isSigner": false,
             "isWritable": false
            }
           ],
           "data": "AQ=="
          }
         ],
         "swapInstruction": {
          "programId": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
          "accounts": [
           {
            "pubkey": "GGztQqQ6pCPaJQnNpXBgELr5cs3WwDakRbh1iEMzjgSJ",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": true,
            "isWritable": false
           },
           {
            "pubkey": "FL5Lp8X3F9GDL4SuSPRXoNUKauUKWgZhsykMYphhdsth",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "DVCeozFGbe6ew3eWTnZByjHeYqTq1cvbrB7JJhkLxaRJ",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "g7dD1FHSemkUQrX1Eak37wzvDjscgBW2pFCENwjLdMX",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "So11111111111111111111111111111111111111112",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "GGztQqQ6pCPaJQnNpXBgELr5cs3WwDakRbh1iEMzjgSJ",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "96FHuHDcv9FL55qhoBoUGAmxZg9XM47fBM3t2vdefGW2",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "23XoPQqGw9WMsLoqTu8HMzJLD6RnXsufbKyWPLJywsCT",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "DVCeozFGbe6ew3eWTnZByjHeYqTq1cvbrB7JJhkLxaRJ",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "HkphEpUqnFBxBuCPEq5j1HA9L8EwmsmRT6UcFKziptM1",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "6nMF76wKdFZaE78eRRDcNikVw1jMKMC4zoj7ibq1N25f",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "J9WJF4NbJwio4DiKiTGsb7uDnxbruWjEVkj7M6bLhCRa",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "EWXF1h46ahk9i4c768wRCxxWjR7eEDs3PAvFwms95hqf",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "AsotAq6Hb5KW6bAExHq2hJctDNuErLEjaVSaR4yJ5WEj",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "5ipEofiHQt2z9EXBZZMbMLcgeD6SFRFGKfQgfo65PKCc",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "DbRjFtYNCvPCs7YSk3Cs1feaRfxe2HuCZnpUYEjmR3nQ",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "GDqetVZ6WdDYJb7edydzqg53CtDWnqQZVSAM8FxeRnvC",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "HT2PLQBcG5EiCcNSaMHAjSgd9F98ecpATbk4Sk5oYuM",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "GGztQqQ6pCPaJQnNpXBgELr5cs3WwDakRbh1iEMzjgSJ",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "9iFER3bpjf1PTTCQCfTRu17EJgvsxo9pVyA9QWwEuX4x",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "HkphEpUqnFBxBuCPEq5j1HA9L8EwmsmRT6UcFKziptM1",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "g7dD1FHSemkUQrX1Eak37wzvDjscgBW2pFCENwjLdMX",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2n6fxuD6PA5NYgEnXXYMh2iWD1JBJ1LGf76kFJAayZmX",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "AbcuyoPeYnddzFoFQudsiFka8qd6tTwvLgxwtpTKTpKC",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "Cqb16WaM7dDDP8koxYASDJLWgan4STDB1R3LiSH8r3GR",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "isSigner": false,
            "isWritable": false
           },
           {
            "pubkey": "BtWQqsst1pN94n7Xp4dDdpAEzM73w3U5Q5tic1khac1v",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2ncinnTcJxbZ1nUHavBVJ3Ap3R4CE7p2LJ6Jtpd1vLzd",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "GhqR11BoirN8qsdRxSTFgaQyCZWCfkTsSY8Viabh2Sgg",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "5wKffUPkhWzqaBnYHbHeMtqpcERF4RTw7QT6mPAS1qKK",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
            "isSigner": false,
            "isWritable": false
           }
          ],
          "data": "0ZhTk3z+2OkAgIQeAAAAAADpGhICAAAAADIAAAAAAAIAAACcECcAARoQJwEC"
         },
         "cleanupInstruction": {
          "programId": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          "accounts": [
           {
            "pubkey": "D85t7QHH1JXh42KgeZyACWPVHrmT8UYWkChh7EBBJk5z",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": false,
            "isWritable": true
           },
           {
            "pubkey": "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE",
            "isSigner": true,
            "isWritable": false
           }
          ],
          "data": "CQ=="
         },
         "otherInstructions": [],
         "tipInstruction": null,
         "addressesByLookupTableAddress": {
          "8RnuH8LaLPSAdBxSWYvL1zReznmtXwPJQsaHVvM8xsUY": [
           "untrusted"
          ],
          "FwFUpbw1uxhE2T8RQN3dhW7wvWj4dHAkV5gt39qt79E6": [
           "untrusted"
          ]
         },
         "transactionVersion": 0
        }
        """#
    static let sharedOuter = "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQADBzmgNQHm1NVRhd0NX9hH6zuXm7cqM0YGozdx2Btj9LAWkV7he2bUkDTvoytJNg5loYxn8yG/t9YRFkbf2pm4wtcD7q5kg8RvmoHO9i+dHgUQRVwMmAT0ylpDMo2VDNanTnvyPNdpHgYw9gDrbYgpy7FKoDkWrUkITYw1KoZQd130AwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAAGgcTOR+IjaLixVV7Ih68JLvx++7Zso/Uvv2jUrJy3qAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA7uF+cngFzE+klUnXg6iDLL+awMtPCchpZ+zFaL8qbRUEBAAFAkANAwAEAAkDAAAAAAAAAAAFBQECAAAGsgIw+k6o0OLa0wAAIwEAAAEBAAIbVnzHolb0NazB7e4pE+mIFW6W0vQgMm6mV33JFUpxQ4yXJY9OJInxuz0QKRSODYMLWhOZ2v8QhASOe9jb6fhZAwEGAAIAHxYgAQABFzAYAAwDDQIZHyAgIRciGBoOAwQPBRAgGyMZHCQGEQclHRcmGB4SBA0IEwkgFAoVCxctANGYU5N8/tjpAICEHgAAAAAA6RoSAgAAAAAyAAAAAAACAAAAnBAnAAEaECcBAiADAgAAAQAJAm5bphJ1osPwRoVn7gNX95055+7DYVWgUewYbryc+40NCgADBwgLDA8QERIJAQUCBAYJCg0O3elaVck1ZDbEBTFVIFQYGld20kf25Qhr61/HjbuoQTcKAgMGBwgLDg8QEQgAAQQFCQoMDQAFBQEDAAAGEdw8SeAebE+fAQAAAAAAIAAAAA=="
    static let sharedInner = "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAIABAY5oDUB5tTVUYXdDV/YR+s7l5u3KjNGBqM3cdgbY/SwFhtWfMeiVvQ1rMHt7ikT6YgVbpbS9CAybqZXfckVSnFDAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAACMlyWPTiSJ8bs9ECkUjg2DC1oTmdr/EIQEjnvY2+n4WQbd9uHXZaGT2cvhRs7reawctIXtX1s3kTqM9YV+/wCpBHnVW/IxwG7udMVuzmgVB/2xst6j9I5RArHNola8E4/u4X5yeAXMT6SVSdeDqIMsv5rAy08JyGln7MVovyptFQUCAAUCwFwVAAIABQEAAAQAAwYBBgEiGgQBAQUwGwEQBxEGHCIEBCMFJBsdEgcIEwkUBB4lHB8mChULJyAFKBshFggRDBcNBBgOGQ8FLdGYU5N8/tjpAICEHgAAAAAA6RoSAgAAAAAyAAAAAAACAAAAnBAnAAEaECcBAgQDBgEBAQkCblumEnWiw/BGhWfuA1f3nTnn7sNhVaBR7BhuvJz7jQ0KAAMHCAsMDxAREggBAgQGCQoNDt3pWlXJNWQ2xAUxVSBUGBpXdtJH9uUIa+tfx427qEE3CgIDBgcICw4PEBEHAAQFCQoMDQ=="
}
