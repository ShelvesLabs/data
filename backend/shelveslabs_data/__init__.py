__version__ = "0.2.0"

# Imported after the version, which the methods answer.
from .datasets import Dataset
from .history.segments import history_dataset
from .methods import PROTOCOL, DataMethods

__all__ = ["PROTOCOL", "DataMethods", "Dataset", "__version__", "history_dataset"]
