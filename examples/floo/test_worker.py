import unittest
from unittest.mock import patch

import worker


class WorkerLifecycleTest(unittest.TestCase):
    def test_interrupted_pairing_terminates_the_created_sandbox(self):
        with (
            patch.object(worker.sys.stdin, "isatty", return_value=True),
            patch.object(worker.floo.App, "lookup"),
            patch.object(worker.floo.Sandbox, "create") as create,
            patch.object(worker.getpass, "getpass", side_effect=KeyboardInterrupt),
            self.assertRaises(KeyboardInterrupt),
        ):
            worker.main()
        create.return_value.terminate.assert_called_once_with(wait=True)


if __name__ == "__main__":
    unittest.main()
