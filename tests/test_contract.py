import csv,json,unittest
from pathlib import Path
from reference.contract import main_rows,selection,at,unique,safe_cell
base=Path(__file__).resolve().parents[1]/"backend"/"fixtures"
class Contract(unittest.TestCase):
    def setUp(self):
        self.d=json.loads((base/"session.json").read_text(encoding="utf-8"))
        self.r=self.d["reviews"][1]
        self.e=self.d["events"][1]
    def invalid(self):self.assertRaises(ValueError,main_rows,self.d)
    def test_golden(self):
        with (base/"expected.csv").open(encoding="utf-8") as f:
            self.assertEqual(list(csv.reader(f))[1:],[[str(v) for v in row] for row in main_rows(self.d)])
    def test_clip(self):
        self.assertEqual(selection(300000,600000,1800000),[dict(shot_id=1,start_time=300,end_time=600,duration=300)])
    def test_10min(self): self.assertEqual(selection(0,600000,600000)[0]["duration"],600)
    def test_invalid_clip(self):
        for args in [(0,600001,700000),(1,1,2),(-1,3,4),(1,5,4),(True,2,5)]:
            self.assertRaises(ValueError,selection,*args)
    def test_absolute(self):self.assertEqual(at(72000,300000,600000),372000)
    def test_end_exclusive(self):self.assertRaises(ValueError,at,300000,300000,600000)
    def test_repeat(self):self.assertIsNone(unique("aaa","aa"))
    def test_empty(self):self.assertIsNone(unique("内容"," "))
    def test_quote(self):self.assertEqual(unique("我选日历","日历"),(2,4))
    def test_unsupported(self):self.r["codes"]=["C99"];self.invalid()
    def test_orphan(self):self.e["refs"]=["none"];self.invalid()
    def test_wrong_time(self):self.e["end"]=378000;self.invalid()
    def test_duplicate_evidence(self):self.e["refs"].append("V02");self.invalid()
    def test_conflict(self):self.e["conflict"]=True;self.invalid()
    def test_ai(self):
        self.d["reviews"][0].update(status="confirmed",actor="student",codes=["C02"]);self.invalid()
    def test_unknown(self):
        self.r["actor"]="unknown";self.assertEqual(len(main_rows(self.d)),1)
    def test_deferred(self):
        self.r["status"]="deferred";self.assertEqual(len(main_rows(self.d)),1)
    def test_many_codes(self):
        self.r["codes"]=["C01","C02"];self.assertEqual(len(main_rows(self.d)),2)
    def test_revision(self):
        self.d["reviews"].append(dict(self.r,status="excluded",revision=2));self.assertEqual(len(main_rows(self.d)),1)
    def test_stale(self):self.d["reviews"].append(self.r.copy());self.invalid()
    def test_initial(self):
        self.r["codes"]=["C04"];main_rows(self.d);self.assertEqual(self.e["codes"],["C02"])
    def test_cells(self):
        for c in [" =A1","\t+1","-3","@abc"]:self.assertTrue(safe_cell(c).startswith("'"))

