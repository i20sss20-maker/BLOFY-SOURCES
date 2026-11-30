import unittest
from browser_qoe import ProgressTracker

def row(key="a",frames=10,position=10,**kw):
    return dict(sampleId=key,totalFrames=frames,currentTime=position,width=640,paused=False,ended=False,seeking=False,readyState=4)|kw

class BrowserProgressTests(unittest.TestCase):
    def test_wait_and_backwards(self):
        t=ProgressTracker()
        t.sample([row(readyState=2)],1)
        r=t.sample([row(position=8,readyState=2)],2)[0]
        self.assertEqual(r["qoe"]["noFrameProgressMs"],1000)
        self.assertEqual(r["qoe"]["waitingMs"],1000)
        self.assertEqual(r["qoe"]["backwardPositionEvents"],1)
        self.assertNotIn("sampleId",r)
    def test_pause_seek_new_element_and_sampling_gap(self):
        t=ProgressTracker()
        t.sample([row()],1)
        for i,v in enumerate([row(paused=True),row(seeking=True),row(key="b"),row(key="b",frames=15)],2):
            q=t.sample([v],i)[0]["qoe"]
            self.assertEqual(q["noFrameProgressMs"],0)
            self.assertEqual(q["backwardPositionEvents"],0)
        self.assertEqual(t.sample([row(key="b",frames=15)],20)[0]["qoe"]["noFrameProgressMs"],0)
    def test_missing_frame_counter_not_freeze(self):
        t=ProgressTracker()
        t.sample([row(frames=None)],1)
        self.assertEqual(t.sample([row(frames=None)],2)[0]["qoe"]["noFrameProgressMs"],0)

if __name__=="__main__": unittest.main()
